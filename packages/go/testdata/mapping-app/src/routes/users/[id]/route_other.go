//go:build !windows && !linux

package usersapi

func platformLabel() string { return "other" }
