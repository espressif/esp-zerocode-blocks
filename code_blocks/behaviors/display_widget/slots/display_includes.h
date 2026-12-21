#include <string.h>
#include <esp_heap_caps.h>
#include "qrcode.h"
#ifndef ZC_DISPLAY_WIDGET_DEFS
#define ZC_DISPLAY_WIDGET_DEFS
/* behaviors/display_widget: its cfg values as compile-time constants, so each
 * instance's code is fixed when the product is generated. */
#define ZC_W_KIND_dot   1
#define ZC_W_KIND_flag  2
#define ZC_W_KIND_value 3
#define ZC_W_KIND_bar   4
#define ZC_W_KIND_icon  5
#define ZC_W_KIND_text  6
#define ZC_W_KIND_qr    7
#define ZC_W_VT_bool 0
#define ZC_W_VT_u8   1
#define ZC_W_VT_i16  2
#define ZC_W_VT_u16  3
#define ZC_W_VT_u32  4
#define ZC_W_PLACE_anchored 1
#define ZC_W_PLACE_card     2
#define ZC_W_PLACE_overlay  3
#define ZC_W_POS_top    APP_DISPLAY_REGION_TOP
#define ZC_W_POS_bottom APP_DISPLAY_REGION_BOTTOM
#define ZC_W_POS_left   APP_DISPLAY_REGION_LEFT
#define ZC_W_POS_right  APP_DISPLAY_REGION_RIGHT
#define ZC_W_POS_center APP_DISPLAY_REGION_CENTER
#define ZC_W_ALIGN_start  APP_DISPLAY_ALIGN_START
#define ZC_W_ALIGN_center APP_DISPLAY_ALIGN_CENTER
#define ZC_W_ALIGN_end    APP_DISPLAY_ALIGN_END
#define ZC_W_DEFAULT_COLOR_default 1
#define ZC_W_DEFAULT_COLOR_white   0
#define ZC_W_DEFAULT_COLOR_black   0
#define ZC_W_DEFAULT_COLOR_red     0
#define ZC_W_DEFAULT_COLOR_orange  0
#define ZC_W_DEFAULT_COLOR_green   0
#define ZC_W_DEFAULT_COLOR_blue    0
#define ZC_W_DEFAULT_COLOR_yellow  0
#define ZC_W_COLOR_white  lv_color_white()
#define ZC_W_COLOR_black  lv_color_black()
#define ZC_W_COLOR_red    lv_palette_main(LV_PALETTE_RED)
#define ZC_W_COLOR_orange lv_palette_main(LV_PALETTE_ORANGE)
#define ZC_W_COLOR_green  lv_palette_main(LV_PALETTE_GREEN)
#define ZC_W_COLOR_blue   lv_palette_main(LV_PALETTE_BLUE)
#define ZC_W_COLOR_yellow lv_palette_main(LV_PALETTE_YELLOW)
/* The smallest QR side a phone reads a provisioning payload from, and the
 * quiet zone around the code, in modules — a phone cannot lock on without it. */
#define ZC_W_QR_MIN_PX 96
#define ZC_W_QR_QUIET  4

/* A param as a number, whatever its type. */
static inline int32_t zc_w_read(app_driver_param_id_t id, int vt)
{
    app_driver_param_val_t v = {};
    app_driver_get_param(id, &v);
    switch (vt) {
        case ZC_W_VT_u8:  return v.u8;
        case ZC_W_VT_i16: return v.i16;
        case ZC_W_VT_u16: return v.u16;
        case ZC_W_VT_u32: return (int32_t)v.u32;
        default:          return v.b ? 1 : 0;
    }
}

/* A widget's box: transparent, sized to what it holds, never taking a touch
 * from what is under it. */
static inline lv_obj_t *zc_w_box(lv_obj_t *host, bool column)
{
    lv_obj_t *box = lv_obj_create(host);
    lv_obj_set_size(box, LV_SIZE_CONTENT, LV_SIZE_CONTENT);
    lv_obj_set_style_bg_opa(box, LV_OPA_TRANSP, 0);
    lv_obj_set_style_border_width(box, 0, 0);
    lv_obj_set_style_pad_all(box, 0, 0);
    lv_obj_set_style_pad_column(box, 4, 0);
    lv_obj_set_style_pad_row(box, 4, 0);
    lv_obj_set_flex_flow(box, column ? LV_FLEX_FLOW_COLUMN : LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(box, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_remove_flag(box, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_remove_flag(box, LV_OBJ_FLAG_CLICKABLE);
    return box;
}
#endif
