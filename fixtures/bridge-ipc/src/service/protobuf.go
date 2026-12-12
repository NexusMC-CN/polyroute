package service

import (
	"context"
	"encoding/json"
	"errors"
	"example.com/bridgepoc/src/schema"
	"google.golang.org/protobuf/proto"
	"strconv"
)

var ErrInput = errors.New("invalid application input")

func Quote(_ context.Context, body []byte) ([]byte, error) {
	var input schema.QuoteRequest
	if proto.Unmarshal(body, &input) != nil {
		return nil, ErrInput
	}
	output, err := quoteResult(&input)
	if err != nil {
		return nil, err
	}
	return proto.Marshal(output)
}

func quoteResult(input *schema.QuoteRequest) (*schema.QuoteResponse, error) {
	if input.Quantity < 1 || input.Quantity > 1000000 {
		return nil, ErrInput
	}
	return &schema.QuoteResponse{AccountId: input.AccountId, TotalMinor: int64(input.Quantity) * 125, Attachment: input.Attachment, Detail: input.Detail}, nil
}

// The example app chooses decimal strings and integer arrays for JSON int64/bytes.
// Both adapters call the same calculation; this is not a Bridge codec.
func QuoteJSON(_ context.Context, body []byte) ([]byte, error) {
	var input struct {
		AccountID  string `json:"accountId"`
		Quantity   int32  `json:"quantity"`
		Attachment []int  `json:"attachment"`
	}
	if json.Unmarshal(body, &input) != nil {
		return nil, ErrInput
	}
	account, err := strconv.ParseInt(input.AccountID, 10, 64)
	if err != nil {
		return nil, ErrInput
	}
	attachment := make([]byte, len(input.Attachment))
	for i, n := range input.Attachment {
		if n < 0 || n > 255 {
			return nil, ErrInput
		}
		attachment[i] = byte(n)
	}
	output, err := quoteResult(&schema.QuoteRequest{AccountId: account, Quantity: input.Quantity, Attachment: attachment})
	if err != nil {
		return nil, err
	}
	// []byte has Base64 semantics in encoding/json, so use the app's numeric array.
	return json.Marshal(struct {
		AccountID  string `json:"accountId"`
		TotalMinor string `json:"totalMinor"`
		Attachment []int  `json:"attachment"`
	}{strconv.FormatInt(output.AccountId, 10), strconv.FormatInt(output.TotalMinor, 10), input.Attachment})
}
