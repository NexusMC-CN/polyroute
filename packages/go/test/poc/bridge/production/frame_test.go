package main

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"io"
	"testing"
)

func TestIPCCrossLanguageVectors(t *testing.T) {
	vectors := []struct {
		hex        string
		kind, mode byte
		id         uint64
		payload    []byte
	}{
		{"505202010000000000000000000000000000000d000000007b22746f6b656e223a2274227d", 1, 0, 0, nil},
		{"5052020301000000000000000000000100000002000000027b7d00ff", 3, 1, 1, []byte{0, 255}},
		{"505202050100000000000000000000010000002b000000007b226b696e64223a22696e707574222c22636f6465223a2258222c226d657373616765223a22626164227d", 5, 1, 1, nil},
	}
	for _, vector := range vectors {
		wire, _ := hex.DecodeString(vector.hex)
		for cut := 0; cut <= len(wire); cut++ {
			frame, err := ipcReadFrame(io.MultiReader(bytes.NewReader(wire[:cut]), bytes.NewReader(wire[cut:])))
			if err != nil || frame.Kind != vector.kind || frame.Mode != vector.mode || frame.RequestID != vector.id || !bytes.Equal(frame.Payload, vector.payload) {
				t.Fatalf("vector split %d: %+v %v", cut, frame, err)
			}
		}
		for cut := 1; cut < len(wire); cut++ {
			if _, err := ipcReadFrame(bytes.NewReader(wire[:cut])); err == nil {
				t.Fatalf("accepted prefix %d", cut)
			}
		}
	}
	wire, err := ipcEncodeFrame(ipcFrame{Kind: 3, Mode: 1, RequestID: 1, Metadata: map[string]any{}, Payload: []byte{0, 255}})
	if err != nil || hex.EncodeToString(wire) != vectors[1].hex {
		t.Fatal("wrong Go vector", err)
	}
}
func TestIPCRejectsHeadersAndMetadata(t *testing.T) {
	wire, _ := ipcEncodeFrame(ipcFrame{Kind: 3, Mode: 1, RequestID: 1, Metadata: map[string]any{}, Payload: []byte{1}})
	for _, offset := range []int{0, 2, 3, 4, 5, 6, 7, 16, 20} {
		header := bytes.Clone(wire[:24])
		header[offset] = 255
		if _, err := ipcReadFrame(bytes.NewReader(header)); err == nil || err == io.EOF || err == io.ErrUnexpectedEOF {
			t.Fatalf("header %d was read before validation: %v", offset, err)
		}
	}
	for _, metadata := range [][]byte{[]byte("null"), []byte("[]"), {255}, {239, 187, 191, 123, 125}} {
		header := bytes.Clone(wire[:24])
		binary.BigEndian.PutUint32(header[16:], uint32(len(metadata)))
		binary.BigEndian.PutUint32(header[20:], 0)
		if _, err := ipcReadFrame(bytes.NewReader(append(header, metadata...))); err == nil {
			t.Fatal("accepted invalid metadata")
		}
	}
}
