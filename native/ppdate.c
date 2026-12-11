// ppdate.exe <filetime> <dest> [<filetime> <dest> ...]: set the creation time of <dest> (Windows FILETIME, 100 ns units).
// The path is read as UTF-16 from the real command line, so any file name works.
#include <windows.h>
#include <shellapi.h>
#include <stdlib.h>
static int set_one(LPCWSTR ft, LPCWSTR path) {
  wchar_t *endp = NULL;
  unsigned long long v = _wcstoui64(ft, &endp, 10);
  if (!v || (endp && *endp)) return 3;
  FILETIME c; c.dwLowDateTime = (DWORD)(v & 0xffffffffu); c.dwHighDateTime = (DWORD)(v >> 32);
  HANDLE d = CreateFileW(path, FILE_WRITE_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, NULL);
  if (d == INVALID_HANDLE_VALUE) return 5;
  BOOL ok = SetFileTime(d, &c, NULL, NULL); CloseHandle(d);
  return ok ? 0 : 6;
}
// Any number of <filetime> <dest> pairs in one call; every pair is tried, the last error is returned.
int main(void) {
  int argc; LPWSTR *argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  if (!argv || argc < 3 || (argc & 1) == 0) return 2;
  int rc = 0;
  for (int i = 1; i + 1 < argc; i += 2) { int r = set_one(argv[i], argv[i + 1]); if (r) rc = r; }
  return rc;
}
