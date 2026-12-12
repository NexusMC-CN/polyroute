package main

import (
// @@IMPORTS@@
)

var compiledBridgeOperations = map[string]ipcOperation{
	// @@OPERATIONS@@
}

func init() {
	compiledBridgeStart = func(token string) (*bridgeInfo, bridgeServer, error) {
		server, err := startIPCServer(token, gatewayArtifactID, compiledBridgeOperations)
		if err != nil {
			return nil, nil, err
		}
		return &bridgeInfo{2, server.Path, 256, 64, 8388608, 8388608, 5000}, server, nil
	}
}
