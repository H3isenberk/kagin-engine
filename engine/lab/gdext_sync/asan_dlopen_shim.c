// Test-only LD_PRELOAD shim for the sanitizer run: Godot on Linux opens GDExtensions with
// RTLD_DEEPBIND, which the AddressSanitizer runtime refuses. This drops that one flag and
// forwards to the next dlopen (the sanitizer's). Never used in normal builds.
#define _GNU_SOURCE
#include <dlfcn.h>

void *dlopen(const char *file, int mode) {
	static void *(*next)(const char *, int) = 0;
	if (!next) next = (void *(*)(const char *, int))dlsym(RTLD_NEXT, "dlopen");
	return next(file, mode & ~RTLD_DEEPBIND);
}
