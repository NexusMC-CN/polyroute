package main

import (
	"bytes"
	"encoding/json"
	"io"
	"math"
	"strconv"
	"unicode/utf8"
)

// Validate the same value domain as Node before dispatch or responding. Token
// traversal stops at the depth/node limits without decoding a full object tree.
func ipcValidJSON(payload []byte) bool {
	if len(payload) > ipcMaxPayload || !utf8.Valid(payload) {
		return false
	}
	decoder := json.NewDecoder(bytes.NewReader(payload))
	decoder.UseNumber()
	nodes := 0
	var visit func(int) bool
	visit = func(depth int) bool {
		nodes++
		if nodes > 100000 || depth > 128 {
			return false
		}
		token, err := decoder.Token()
		if err != nil {
			return false
		}
		switch value := token.(type) {
		case json.Number:
			number, err := strconv.ParseFloat(string(value), 64)
			return err == nil && !math.IsInf(number, 0) && !math.IsNaN(number) && (math.Trunc(number) != number || math.Abs(number) <= 9007199254740991)
		case json.Delim:
			switch value {
			case '[':
				for decoder.More() {
					if !visit(depth + 1) {
						return false
					}
				}
				end, err := decoder.Token()
				return err == nil && end == json.Delim(']')
			case '{':
				for decoder.More() {
					key, err := decoder.Token()
					if err != nil {
						return false
					}
					name, ok := key.(string)
					if !ok || name == "toJSON" || !visit(depth+1) {
						return false
					}
				}
				end, err := decoder.Token()
				return err == nil && end == json.Delim('}')
			default:
				return false
			}
		case nil, bool, string:
			return true
		default:
			return false
		}
	}
	if !visit(0) {
		return false
	}
	_, err := decoder.Token()
	return err == io.EOF
}
