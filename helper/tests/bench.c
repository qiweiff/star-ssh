// Run in a disposable Linux container, with both release binaries on tmpfs.
// A small spawn parent avoids counting a Python interpreter's RSS at fork.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/resource.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;
static double millis(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1000. + t.tv_nsec / 1.e6;
}
static double cpu(struct timeval t) { return t.tv_sec * 1000. + t.tv_usec / 1000.; }

int main(int argc, char **argv) {
    if (argc < 4) return 2;
    posix_spawn_file_actions_t act;
    if (posix_spawn_file_actions_init(&act) ||
        posix_spawn_file_actions_addopen(&act, 1, "/dev/null", O_WRONLY, 0)) return 2;
    char *binaries[2] = {argv[1], argv[2]};
    for (int n = -3; n < 31; n++) {
        for (int i = 0; i < 2; i++) {
            int variant = (i + n + 4) % 2;
            char *executable = binaries[variant];
            char **args = argv + 2;
            args[0] = executable;
            struct rusage usage;
            int status;
            pid_t child;
            double t = millis();
            int rc = posix_spawn(&child, executable, &act, NULL, args, environ);
            if (rc) { errno=rc; perror("spawn"); return 1; }
            if (wait4(child, &status, 0, &usage) != child ||
                !WIFEXITED(status) || WEXITSTATUS(status) != 0) return 1;
            if (n >= 0)
                printf("%d %.5f %.5f %ld\n", variant, millis()-t,
                       cpu(usage.ru_utime) + cpu(usage.ru_stime), usage.ru_maxrss);
        }
    }
    posix_spawn_file_actions_destroy(&act);
    return 0;
}
