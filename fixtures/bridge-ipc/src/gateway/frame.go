package main

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"unicode/utf8"
)

const frameHeaderBytes = 24
const maxMetadataBytes = 4096
const maxPayloadBytes = 1048576
const protocolVersion = 2

// Frame is the experimental PoC envelope; Payload is opaque to this layer.
type Frame struct {
	Kind      byte
	Mode      byte
	RequestID uint64
	Metadata  map[string]any
	Payload   []byte
}

func validateFrameFields(kind, mode byte) error {
	if kind < 1 || kind > 6 || mode > 1 {
		return errors.New("invalid frame kind or mode")
	}
	return nil
}

func validateFrameLengths(metadata, payload uint64) error {
	if metadata > maxMetadataBytes || payload > maxPayloadBytes {
		return errors.New("frame length exceeds limit")
	}
	return nil
}

func encodeFrame(frame Frame) ([]byte, error) {
	if err := validateFrameFields(frame.Kind, frame.Mode); err != nil {
		return nil, err
	}
	var metadata []byte
	var err error
	if frame.Metadata != nil {
		metadata, err = json.Marshal(frame.Metadata)
		if err != nil {
			return nil, err
		}
	}
	if err = validateFrameLengths(uint64(len(metadata)), uint64(len(frame.Payload))); err != nil {
		return nil, err
	}
	wire := make([]byte, frameHeaderBytes+len(metadata)+len(frame.Payload))
	copy(wire, []byte{'P', 'R', protocolVersion, frame.Kind, frame.Mode})
	binary.BigEndian.PutUint64(wire[8:], frame.RequestID)
	binary.BigEndian.PutUint32(wire[16:], uint32(len(metadata)))
	binary.BigEndian.PutUint32(wire[20:], uint32(len(frame.Payload)))
	copy(wire[frameHeaderBytes:], metadata)
	copy(wire[frameHeaderBytes+len(metadata):], frame.Payload)
	return wire, nil
}

// readFrame validates declared lengths before allocating or reading the body.
func readFrame(reader io.Reader) (Frame, error) {
	var frame Frame
	var header [frameHeaderBytes]byte
	if _, err := io.ReadFull(reader, header[:]); err != nil {
		return frame, err
	}
	if header[0] != 'P' || header[1] != 'R' || header[2] != protocolVersion || header[5] != 0 || header[6] != 0 || header[7] != 0 {
		return frame, errors.New("invalid frame header")
	}
	if err := validateFrameFields(header[3], header[4]); err != nil {
		return frame, err
	}
	metadataLength := binary.BigEndian.Uint32(header[16:])
	payloadLength := binary.BigEndian.Uint32(header[20:])
	if err := validateFrameLengths(uint64(metadataLength), uint64(payloadLength)); err != nil {
		return frame, err
	}
	body := make([]byte, int(metadataLength)+int(payloadLength))
	if _, err := io.ReadFull(reader, body); err != nil {
		if err == io.EOF {
			err = io.ErrUnexpectedEOF
		}
		return frame, err
	}
	if metadataLength > 0 {
		metadata := body[:metadataLength]
		if !utf8.Valid(metadata) {
			return frame, errors.New("invalid frame metadata UTF-8")
		}
		if err := json.Unmarshal(metadata, &frame.Metadata); err != nil {
			return frame, err
		}
		if frame.Metadata == nil {
			return frame, errors.New("frame metadata must be an object")
		}
	}
	frame.Kind, frame.Mode = header[3], header[4]
	frame.RequestID = binary.BigEndian.Uint64(header[8:])
	frame.Payload = body[metadataLength:]
	return frame, nil
}
