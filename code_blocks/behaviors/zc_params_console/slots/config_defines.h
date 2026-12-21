/* zc params set carries a whole JSON document on one console line, and the
   studio allows a string param of 1024 characters: 4096 holds one in
   three-byte UTF-8, or with about a thousand quotes or backslashes in it (each
   is escaped twice on the way). A longer line is refused with an answer. Read
   by app_console (default 256), which keeps its history's worst case as it was. */
#ifndef APP_CONSOLE_LINE_MAX
#define APP_CONSOLE_LINE_MAX 4096
#endif
