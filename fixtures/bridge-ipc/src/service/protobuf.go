package service

import (
	"context"
	"errors"
	"example.com/bridgepoc/src/schema"
	"google.golang.org/protobuf/proto"
)

var ErrInput = errors.New("invalid application input")

func Quote(_ context.Context, body []byte) ([]byte, error) {
	var input schema.QuoteRequest
	if proto.Unmarshal(body, &input) != nil || input.Quantity < 1 || input.Quantity > 1000000 {
		return nil, ErrInput
	}
	return proto.Marshal(&schema.QuoteResponse{AccountId: input.AccountId, TotalMinor: int64(input.Quantity) * 125, Attachment: input.Attachment, Detail: input.Detail})
}
