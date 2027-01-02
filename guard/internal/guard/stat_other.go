//go:build !darwin && !linux

package guard

import "io/fs"

func fileStatMeta(_ fs.FileInfo) (ino uint64, ctimeNs int64) {
	return 0, 0
}

func fileStatDevice(_ fs.FileInfo) uint64 {
	return 0
}

func ownedByCurrentUser(_ fs.FileInfo) bool {
	return false
}
