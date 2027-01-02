//go:build darwin

package guard

import (
	"io/fs"
	"os"
	"syscall"
)

func fileStatMeta(info fs.FileInfo) (ino uint64, ctimeNs int64) {
	if st, ok := info.Sys().(*syscall.Stat_t); ok && st != nil {
		return st.Ino, st.Ctimespec.Nano()
	}
	return 0, 0
}

func fileStatDevice(info fs.FileInfo) uint64 {
	if st, ok := info.Sys().(*syscall.Stat_t); ok && st != nil {
		return uint64(st.Dev)
	}
	return 0
}

func ownedByCurrentUser(info fs.FileInfo) bool {
	st, ok := info.Sys().(*syscall.Stat_t)
	return ok && st != nil && int(st.Uid) == os.Getuid()
}
