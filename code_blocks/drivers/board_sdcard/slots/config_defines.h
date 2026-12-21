/* {{prefix}}: the board's SD card ('{{cfg.device}}'), powered and mounted by the
 * board manager at boot. Read and write it with plain stdio/POSIX calls on paths
 * under {{prefix}}_MOUNT_POINT — e.g. fopen({{prefix}}_MOUNT_POINT "/log.csv", "a"). */
#define {{prefix}}_MOUNT_POINT    "{{cfg.mount_point}}"
#define {{prefix}}_MAX_OPEN_FILES {{cfg.max_files}}

#include <errno.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>

/* True when the card is mounted (it is absent, or failed to mount, otherwise). */
static inline bool {{prefix_lc}}_ready(void)
{
    struct stat st;
    return stat({{prefix}}_MOUNT_POINT, &st) == 0 && S_ISDIR(st.st_mode);
}

/* "<mount point>/<rel>" into out. Returns false if it does not fit. */
static inline bool {{prefix_lc}}_path(char *out, size_t len, const char *rel)
{
    while (rel && *rel == '/') {
        rel++;
    }
    int n = snprintf(out, len, "%s/%s", {{prefix}}_MOUNT_POINT, rel ? rel : "");
    return n > 0 && (size_t)n < len;
}

/* mkdir -p for a directory relative to the card. 0, or a negative errno. */
static inline int {{prefix_lc}}_mkdirs(const char *rel)
{
    char path[256];
    if (!{{prefix_lc}}_path(path, sizeof(path), rel)) {
        return -ENAMETOOLONG;
    }
    size_t base = strlen({{prefix}}_MOUNT_POINT) + 1;
    for (size_t i = base; ; i++) {
        if (path[i] == '/' || path[i] == '\0') {
            char c = path[i];
            path[i] = '\0';
            if (i > base && mkdir(path, 0775) != 0 && errno != EEXIST) {
                return -errno;
            }
            path[i] = c;
            if (c == '\0') {
                break;
            }
        }
    }
    return 0;
}
