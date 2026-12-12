package main

import (
	"strings"
	"testing"
)

func TestIPCJSONDomain(t *testing.T) {
	for _, input := range []string{"null", "true", "1.5", "-0", "9007199254740991", "1e-999", "[1,2]", "{}", "[" + strings.Repeat("1e15,", 99998) + "1e15]"} {
		if !ipcValidJSON([]byte(input)) {
			t.Fatalf("rejected valid JSON (length %d)", len(input))
		}
	}
	for _, input := range []string{"9007199254740992", "1e999", "null null", "{", "01", string([]byte{255}), strings.Repeat("[", 129) + "null" + strings.Repeat("]", 129), "[" + strings.Repeat("null,", 100000) + "null]", string([]byte{123, 34}) + "toJSON" + string([]byte{34, 58, 49, 125})} {
		if ipcValidJSON([]byte(input)) {
			t.Fatalf("accepted invalid JSON (length %d)", len(input))
		}
	}
}
