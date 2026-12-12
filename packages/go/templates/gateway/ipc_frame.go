package main

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"unicode/utf8"
)

const ipcHeaderBytes = 24
const ipcMaxMetadata = 4096
const ipcMaxPayload = 1048576

type ipcFrame struct {
	Kind      byte
	Mode      byte
	RequestID uint64
	Metadata  map[string]any
	Payload   []byte
}

func ipcEncodeFrame(frame ipcFrame) ([]byte, error) {
	if frame.Kind < 1 || frame.Kind > 6 || frame.Mode > 1 {
		return nil, errors.New("invalid IPC frame fields")
	}
	var metadata []byte
	if frame.Metadata != nil {
		var err error
		metadata, err = json.Marshal(frame.Metadata)
		if err != nil {
			return nil, err
		}
	}
	if len(metadata) > ipcMaxMetadata || len(frame.Payload) > ipcMaxPayload {
		return nil, errors.New("IPC frame length exceeds limit")
	}
	wire := make([]byte, ipcHeaderBytes+len(metadata)+len(frame.Payload))
	copy(wire, []byte{'P', 'R', 2, frame.Kind, frame.Mode})
	binary.BigEndian.PutUint64(wire[8:], frame.RequestID)
	binary.BigEndian.PutUint32(wire[16:], uint32(len(metadata)))
	binary.BigEndian.PutUint32(wire[20:], uint32(len(frame.Payload)))
	copy(wire[ipcHeaderBytes:], metadata)
	copy(wire[ipcHeaderBytes+len(metadata):], frame.Payload)
	return wire, nil
}
func ipcReadFrame(reader io.Reader) (ipcFrame, error) {
	var frame ipcFrame
	var header [ipcHeaderBytes]byte
	if _, err := io.ReadFull(reader, header[:]); err != nil {
		return frame, err
	}
	if header[0] != 'P' || header[1] != 'R' || header[2] != 2 || header[3] < 1 || header[3] > 6 || header[4] > 1 || header[5] != 0 || header[6] != 0 || header[7] != 0 {
		return frame, errors.New("invalid IPC frame header")
	}
	metadataLength, payloadLength := binary.BigEndian.Uint32(header[16:]), binary.BigEndian.Uint32(header[20:])
	if metadataLength > ipcMaxMetadata || payloadLength > ipcMaxPayload {
		return frame, errors.New("IPC frame length exceeds limit")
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
			return frame, errors.New("invalid IPC metadata encoding")
		}
		if err := json.Unmarshal(metadata, &frame.Metadata); err != nil {
			return frame, err
		}
		if frame.Metadata == nil {
			return frame, errors.New("IPC metadata must be an object")
		}
	}
	frame.Kind, frame.Mode, frame.RequestID, frame.Payload = header[3], header[4], binary.BigEndian.Uint64(header[8:]), body[metadataLength:]
	return frame, nil
}
