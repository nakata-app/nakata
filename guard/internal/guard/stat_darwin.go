//go:build darwin

package guard

import (
	"io/fs"
	"syscall"
)

func fileStatMeta(info fs.FileInfo) (ino uint64, ctimeNs int64) {
	if st, ok := info.Sys().(*syscall.Stat_t); ok && st != nil {
		return st.Ino, st.Ctimespec.Nano()
	}
	return 0, 0
}
