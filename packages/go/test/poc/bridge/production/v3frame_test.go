package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"strconv"
	"testing"
)

func TestIPCV3SharedVectors(t *testing.T) {
	var vectors []struct {
		Name            string
		Kind, Mode      byte
		ID              string
		Metadata        map[string]any
		PayloadHex, Hex string
	}
	data, err := os.ReadFile("v3vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(data, &vectors); err != nil {
		t.Fatal(err)
	}
	for _, v := range vectors {
		wire, _ := hex.DecodeString(v.Hex)
		payload, _ := hex.DecodeString(v.PayloadHex)
		id, _ := strconv.ParseUint(v.ID, 10, 64)
		frame := ipcFrame{Kind: v.Kind, Mode: v.Mode, RequestID: id, Metadata: v.Metadata, Payload: payload}
		encoded, err := ipcEncodeV3Frame(frame)
		if err != nil || !bytes.Equal(encoded, wire) {
			t.Fatalf("%s encode %x %v", v.Name, encoded, err)
		}
		for split := 0; split <= len(wire); split++ {
			decoded, err := ipcReadV3Frame(io.MultiReader(bytes.NewReader(wire[:split]), bytes.NewReader(wire[split:])))
			if err != nil || decoded.Kind != v.Kind || decoded.Mode != v.Mode || decoded.RequestID != id || !bytes.Equal(decoded.Payload, payload) {
				t.Fatalf("%s split %d %v", v.Name, split, err)
			}
		}
		if _, err = ipcReadFrame(bytes.NewReader(wire)); err == nil {
			t.Fatal("v2 accepted v3")
		}
	}
}
