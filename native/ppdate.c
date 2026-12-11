// ppdate.exe <filetime> <dest> [<filetime> <dest> ...]: set the creation time of <dest> (Windows FILETIME, 100 ns units).
// The path is read as UTF-16 from the real command line, so any file name works.
#include <windows.h>
#include <shellapi.h>
#include <errno.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

// For paths at or above MAX_PATH, prepend \\?\ (or \\?\UNC\ for UNC shares) and normalize '/'.
// Returns a HeapAlloc'd wide string that the caller must free with HeapFree, or NULL if not needed/applicable.
static LPWSTR make_long_path(LPCWSTR path) {
  size_t len = wcslen(path);
  if (len < MAX_PATH - 1) return NULL;
  if (wcsncmp(path, L"\\\\?\\", 4) == 0 || wcsncmp(path, L"\\\\.\\", 4) == 0) return NULL;
  BOOL is_unc = (len >= 2 && (path[0] == L'\\' || path[0] == L'/') && (path[1] == L'\\' || path[1] == L'/'));
  BOOL is_drive = (len >= 3 &&
                   ((path[0] >= L'A' && path[0] <= L'Z') || (path[0] >= L'a' && path[0] <= L'z')) &&
                   path[1] == L':' && (path[2] == L'\\' || path[2] == L'/'));
  if (!is_unc && !is_drive) return NULL;
  const wchar_t *prefix = is_unc ? L"\\\\?\\UNC\\" : L"\\\\?\\";
  size_t plen = is_unc ? 8 : 4;
  const wchar_t *rest = is_unc ? (path + 2) : path;
  size_t rlen = is_unc ? (len - 2) : len;
  if (rlen > (SIZE_MAX / sizeof(wchar_t)) - plen - 1) return NULL;
  LPWSTR out = (LPWSTR)HeapAlloc(GetProcessHeap(), 0, (plen + rlen + 1) * sizeof(wchar_t));
  if (!out) return NULL;
  memcpy(out, prefix, plen * sizeof(wchar_t));
  for (size_t i = 0; i < rlen; ++i) out[plen + i] = (rest[i] == L'/') ? L'\\' : rest[i];
  out[plen + rlen] = L'\0';
  return out;
}

static int set_one(LPCWSTR ft, LPCWSTR path) {
  if (!ft || ft[0] < L'0' || ft[0] > L'9') return 3;
  if (!path || !*path) return 4;
  wchar_t *endp = NULL;
  errno = 0;
  unsigned long long v = _wcstoui64(ft, &endp, 10);
  if (errno == ERANGE || !v || !endp || *endp != L'\0') return 3;
  FILETIME c;
  c.dwLowDateTime = (DWORD)(v & 0xffffffffu);
  c.dwHighDateTime = (DWORD)(v >> 32);
  LPWSTR longp = make_long_path(path);
  HANDLE d = CreateFileW(longp ? longp : path, FILE_WRITE_ATTRIBUTES,
                         FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                         NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, NULL);
  if (longp) HeapFree(GetProcessHeap(), 0, longp);
  if (d == INVALID_HANDLE_VALUE) return 5;
  BOOL ok = SetFileTime(d, &c, NULL, NULL);
  CloseHandle(d);
  return ok ? 0 : 6;
}

// Any number of <filetime> <dest> pairs in one call; every pair is tried, the last error is returned.
int main(void) {
  int argc = 0;
  LPWSTR *argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  if (!argv) return 2;
  if (argc < 3 || (argc & 1) == 0) {
    LocalFree(argv);
    return 2;
  }
  int rc = 0;
  for (int i = 1; i + 1 < argc; i += 2) {
    int r = set_one(argv[i], argv[i + 1]);
    if (r) rc = r;
  }
  LocalFree(argv);
  return rc;
}
