package main

import (
	"context"
	"fmt"
	"io"
	"reflect"
	"sync"
	// @@IMPORTS@@
)

type ipcRegistrar struct {
	mu         sync.Mutex
	operations map[string]ipcOperation
	frozen     bool
	err        error
}

func (r *ipcRegistrar) handle(name string, operation ipcOperation) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.err != nil {
		return r.err
	}
	if r.frozen {
		return fmt.Errorf("Bridge registry is frozen")
	}
	if len(r.operations) >= 4096 || len(name) > 128 || !ipcOperationPattern.MatchString(name) || operation.Mode < 2 && operation.Handler == nil || operation.Mode == 2 && operation.StreamHandler == nil {
		r.err = fmt.Errorf("invalid Bridge registration or nil handler")
		return r.err
	}
	if _, exists := r.operations[name]; exists {
		r.err = fmt.Errorf("duplicate Bridge operation: %s", name)
		return r.err
	}
	r.operations[name] = operation
	return nil
}
func (r *ipcRegistrar) HandleJSON(name string, h func(context.Context, []byte) ([]byte, error)) error {
	return r.handle(name, ipcOperation{Mode: 0, Handler: h})
}
func (r *ipcRegistrar) HandleBytes(name string, h func(context.Context, []byte) ([]byte, error)) error {
	return r.handle(name, ipcOperation{Mode: 1, Handler: h})
}
func (r *ipcRegistrar) HandleStream(name string, h func(context.Context, io.Reader, io.Writer, func() error) error) error {
	return r.handle(name, ipcOperation{Mode: 2, StreamHandler: h})
}
func (r *ipcRegistrar) outbound() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.frozen {
		r.err = fmt.Errorf("Bridge outbound calls are forbidden during registration")
		return r.err
	}
	return nil
}
func (r *ipcRegistrar) CallNodeJSON(ctx context.Context, name string, b []byte) ([]byte, error) {
	if err := r.outbound(); err != nil {
		return nil, err
	}
	return ipcCallNode(ctx, name, 0, b)
}
func (r *ipcRegistrar) CallNodeBytes(ctx context.Context, name string, b []byte) ([]byte, error) {
	if err := r.outbound(); err != nil {
		return nil, err
	}
	return ipcCallNode(ctx, name, 1, b)
}
func (r *ipcRegistrar) CallNodeStream(ctx context.Context, name string, in io.Reader, out io.Writer, closeWrite func() error) error {
	if err := r.outbound(); err != nil {
		return err
	}
	return ipcCallNodeStream(ctx, name, in, out, closeWrite)
}

var expectedBridgeCatalog = map[string]byte{
	// @@EXPECTED@@
}

func collectBridgeOperations() (map[string]ipcOperation, error) {
	operations := map[string]ipcOperation{}
	for name, op := range compiledBridgeOperations {
		operations[name] = op
	}
	r := &ipcRegistrar{operations: operations}
	// @@REGISTRATIONS@@
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.err != nil {
		return nil, r.err
	}
	r.frozen = true
	if expectedBridgeCatalog != nil {
		if len(expectedBridgeCatalog) != len(operations) {
			return nil, fmt.Errorf("Bridge registration catalog changed since build")
		}
		for name, op := range operations {
			if mode, ok := expectedBridgeCatalog[name]; !ok || mode != op.Mode {
				return nil, fmt.Errorf("Bridge registration catalog changed: %s", name)
			}
		}
	}
	return operations, nil
}

// Keep signature validation exact even when an application uses an empty interface.
func validateBridgeRegistrar(fn any) error {
	t := reflect.TypeOf(fn)
	if t.Kind() != reflect.Func || t.IsVariadic() || t.NumIn() != 1 || t.In(0).Kind() != reflect.Interface || t.In(0).NumMethod() != 6 || t.NumOut() != 1 || t.Out(0) != reflect.TypeOf((*error)(nil)).Elem() {
		return fmt.Errorf("invalid Bridge registration signature")
	}
	return nil
}
