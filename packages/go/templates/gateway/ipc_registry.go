package main

import (
// @@IMPORTS@@
)

var compiledBridgeOperations = map[string]ipcOperation{
	// @@OPERATIONS@@
}

func init() {
	// @@REQUIRE_V3@@
	compiledBridgeStart = func(token string) (*bridgeInfo, bridgeServer, error) {
		operations, err := collectBridgeOperations()
		if err != nil {
			return nil, nil, err
		}
		server, err := startIPCServer(token, gatewayArtifactID, operations)
		if err != nil {
			return nil, nil, err
		}
		bridgePinRequest = server.pinRequest
		bridgeInstanceReady = server.instanceReady
		bridgeInstanceBusy = server.instanceBusy
		return &bridgeInfo{2, server.Path, 256, 64, 8388608, 8388608, 5000}, server, nil
	}
}
