package main

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"io"
	"strings"
	"testing"
)

const goldenFrame = "505202030100000000000000000000010000002b000000037b226f7065726174696f6e223a226563686f2e6279746573222c2274696d656f75744d73223a353030307d00ff01"

func sampleFrame() Frame {
	return Frame{Kind: 3, Mode: 1, RequestID: 1, Metadata: map[string]any{"operation": "echo.bytes", "timeoutMs": 5000}, Payload: []byte{0, 255, 1}}
}

func TestFrameGolden(t *testing.T) {
	encoded, err := encodeFrame(sampleFrame())
	if err != nil {
		t.Fatal(err)
	}
	if hex.EncodeToString(encoded) != goldenFrame {
		t.Fatalf("unexpected wire bytes: %x", encoded)
	}
	decoded, err := readFrame(bytes.NewReader(encoded))
	if err != nil {
		t.Fatal(err)
	}
	if decoded.Kind != 3 || decoded.Mode != 1 || decoded.RequestID != 1 || decoded.Metadata["operation"] != "echo.bytes" || !bytes.Equal(decoded.Payload, []byte{0, 255, 1}) {
		t.Fatalf("unexpected decoded frame: %#v", decoded)
	}
}

type shortReader struct {
	reader io.Reader
	limit  int
}

func (s shortReader) Read(p []byte) (int, error) {
	if len(p) > s.limit {
		p = p[:s.limit]
	}
	return s.reader.Read(p)
}

func TestFramePartialAndCombined(t *testing.T) {
	encoded, _ := hex.DecodeString(goldenFrame)
	for limit := 1; limit <= len(encoded); limit++ {
		reader := shortReader{bytes.NewReader(append(append([]byte{}, encoded...), encoded...)), limit}
		for n := 0; n < 2; n++ {
			got, err := readFrame(reader)
			if err != nil || !bytes.Equal(got.Payload, []byte{0, 255, 1}) {
				t.Fatalf("limit %d: %v %#v", limit, err, got)
			}
		}
		if _, err := readFrame(reader); err != io.EOF {
			t.Fatalf("clean EOF: %v", err)
		}
	}
}

func TestFrameTruncated(t *testing.T) {
	encoded, _ := hex.DecodeString(goldenFrame)
	for end := 1; end < len(encoded); end++ {
		if _, err := readFrame(bytes.NewReader(encoded[:end])); err == nil || err == io.EOF {
			t.Fatalf("accepted truncated prefix %d", end)
		}
	}
}

func TestFrameBadHeaders(t *testing.T) {
	encoded, _ := hex.DecodeString(goldenFrame)
	for _, test := range []struct {
		offset int
		value  byte
	}{{0, 0}, {2, 1}, {3, 0}, {3, 7}, {4, 2}, {5, 1}, {6, 1}, {7, 1}} {
		header := append([]byte{}, encoded[:24]...)
		header[test.offset] = test.value
		if _, err := readFrame(bytes.NewReader(header)); err == nil {
			t.Fatalf("accepted header %d/%d", test.offset, test.value)
		}
	}
	for _, test := range []struct {
		offset int
		value  uint32
	}{{16, 4097}, {20, 1048577}, {16, 0xffffffff}, {20, 0xffffffff}} {
		header := append([]byte{}, encoded[:24]...)
		binary.BigEndian.PutUint32(header[test.offset:], test.value)
		if _, err := readFrame(bytes.NewReader(header)); err == nil || err == io.EOF || err == io.ErrUnexpectedEOF {
			t.Fatalf("did not reject length before body read: %v", err)
		}
	}
}

func TestFrameMetadataAndEmpty(t *testing.T) {
	encoded, _ := hex.DecodeString(goldenFrame)
	for _, metadata := range [][]byte{{255}, []byte("{bad"), []byte("null"), []byte("[]"), []byte("\ufeff{}")} {
		header := append([]byte{}, encoded[:24]...)
		binary.BigEndian.PutUint32(header[16:], uint32(len(metadata)))
		binary.BigEndian.PutUint32(header[20:], 0)
		if _, err := readFrame(bytes.NewReader(append(header, metadata...))); err == nil {
			t.Fatalf("accepted metadata %q", metadata)
		}
	}
	frame := Frame{Kind: 6, Mode: 0, RequestID: ^uint64(0)}
	wire, err := encodeFrame(frame)
	if err != nil {
		t.Fatal(err)
	}
	got, err := readFrame(bytes.NewReader(wire))
	if err != nil || got.RequestID != frame.RequestID || got.Metadata != nil || len(got.Payload) != 0 {
		t.Fatalf("empty frame: %#v %v", got, err)
	}
}

func TestFrameOutgoingLimits(t *testing.T) {
	for _, frame := range []Frame{{Kind: 0}, {Kind: 7}, {Kind: 3, Mode: 2}, {Kind: 3, Payload: make([]byte, 1048577)}, {Kind: 3, Metadata: map[string]any{"value": string(make([]byte, 4096))}}} {
		if _, err := encodeFrame(frame); err == nil {
			t.Fatalf("accepted invalid outgoing frame %#v", frame)
		}
	}
}

func TestFrameExactLimits(t *testing.T) {
	frame := sampleFrame()
	frame.Metadata = map[string]any{"a": strings.Repeat("x", 4088)}
	frame.Payload = bytes.Repeat([]byte{255}, maxPayloadBytes)
	wire, err := encodeFrame(frame)
	if err != nil {
		t.Fatal(err)
	}
	if binary.BigEndian.Uint32(wire[16:]) != maxMetadataBytes {
		t.Fatal("metadata boundary does not match")
	}
	got, err := readFrame(bytes.NewReader(wire))
	if err != nil || !bytes.Equal(got.Payload, frame.Payload) {
		t.Fatalf("exact limit roundtrip failed: %v", err)
	}
}
