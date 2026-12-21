{{#if cfg.console}}
/* {{prefix_lc}}: console commands for the board's SD card. Paths are relative to
 * the card ("logs/today.csv"); "/" or nothing is the card's root. */

static void {{prefix_lc}}_report(void)
{
    uint64_t total = 0, free_b = 0;
    if (!{{prefix_lc}}_ready()) {
        printf("SD card '{{cfg.device}}': not mounted at %s (no card, or it failed to mount)\n",
               {{prefix}}_MOUNT_POINT);
        return;
    }
    if (esp_vfs_fat_info({{prefix}}_MOUNT_POINT, &total, &free_b) == ESP_OK) {
        /* MB as u32: newlib nano printf has no 64-bit conversions. */
        printf("SD card '{{cfg.device}}': mounted at %s, %" PRIu32 " MB free of %" PRIu32 " MB\n",
               {{prefix}}_MOUNT_POINT, (uint32_t)(free_b >> 20), (uint32_t)(total >> 20));
    } else {
        printf("SD card '{{cfg.device}}': mounted at %s\n", {{prefix}}_MOUNT_POINT);
    }
}

static int {{prefix_lc}}_info_cmd(int argc, char **argv)
{
    (void)argc; (void)argv;
    {{prefix_lc}}_report();
    return 0;
}

static int {{prefix_lc}}_ls_cmd(int argc, char **argv)
{
    char path[256];
    if (!{{prefix_lc}}_path(path, sizeof(path), argc > 1 ? argv[1] : "")) {
        printf("path too long\n");
        return 1;
    }
    DIR *d = opendir(path);
    if (!d) {
        printf("cannot open %s: %s\n", path, strerror(errno));
        return 1;
    }
    struct dirent *e;
    while ((e = readdir(d)) != NULL) {
        /* path (256) + '/' + d_name (256) + NUL. */
        char full[520];
        struct stat st;
        int n = snprintf(full, sizeof(full), "%s/%s", path, e->d_name);
        bool have = n > 0 && (size_t)n < sizeof(full) && stat(full, &st) == 0;
        if (have && S_ISDIR(st.st_mode)) {
            printf("  %s/\n", e->d_name);
        } else {
            printf("  %-32s %" PRIu32 "\n", e->d_name, (uint32_t)(have ? st.st_size : 0));
        }
    }
    closedir(d);
    return 0;
}

static int {{prefix_lc}}_cat_cmd(int argc, char **argv)
{
    if (argc < 2) {
        printf("usage: sd-cat <file> [max bytes, default 2048]\n");
        return 1;
    }
    char path[256];
    if (!{{prefix_lc}}_path(path, sizeof(path), argv[1])) {
        printf("path too long\n");
        return 1;
    }
    long max = argc > 2 ? strtol(argv[2], NULL, 10) : 2048;
    FILE *f = fopen(path, "r");
    if (!f) {
        printf("cannot open %s: %s\n", path, strerror(errno));
        return 1;
    }
    char buf[128];
    size_t n;
    long left = max;
    while (left > 0 && (n = fread(buf, 1, left < (long)sizeof(buf) ? (size_t)left : sizeof(buf), f)) > 0) {
        fwrite(buf, 1, n, stdout);
        left -= (long)n;
    }
    fclose(f);
    printf("\n");
    return 0;
}

static int {{prefix_lc}}_mkdir_cmd(int argc, char **argv)
{
    if (argc < 2) {
        printf("usage: sd-mkdir <dir>\n");
        return 1;
    }
    int err = {{prefix_lc}}_mkdirs(argv[1]);
    if (err != 0) {
        printf("mkdir failed: %s\n", strerror(-err));
        return 1;
    }
    return 0;
}

static int {{prefix_lc}}_rm_cmd(int argc, char **argv)
{
    if (argc < 3 || strcmp(argv[2], "--yes") != 0) {
        printf("usage: sd-rm <file or empty dir> --yes\n");
        return 1;
    }
    char path[256];
    if (!{{prefix_lc}}_path(path, sizeof(path), argv[1])) {
        printf("path too long\n");
        return 1;
    }
    if (remove(path) != 0 && rmdir(path) != 0) {
        printf("cannot remove %s: %s\n", path, strerror(errno));
        return 1;
    }
    return 0;
}
{{/if}}
