/* Requested capture geometry. In app_config.h rather than beside its one user
 * because the numbers are worth being able to grep for in a generated tree, and
 * because a second consumer (a snapshot endpoint, a preview) would otherwise
 * restate them. */
#define {{prefix}}_WIDTH         {{cfg.width}}
#define {{prefix}}_HEIGHT        {{cfg.height}}
#define {{prefix}}_FPS           {{cfg.fps}}
#define {{prefix}}_BITRATE_KBPS  {{cfg.bitrate_kbps}}
