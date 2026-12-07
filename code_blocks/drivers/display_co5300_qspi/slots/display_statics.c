/* The CO5300 takes draw windows on a pixel grid: X start and width on 4
 * pixels, Y on 2 (what the Mosaico BSP and GSP's presenter align to). Handed
 * an unaligned LVGL area it snaps the window while the host streams the
 * unsnapped width, and the rows slant. Why: ALIGNED_AREA_PANELS in
 * engine/src/generator.ts. */
static void {{prefix_lc}}_round_window(lv_area_t *area)
{
    area->x1 &= ~3;
    area->x2 |= 3;
    area->y1 &= ~1;
    area->y2 |= 1;
    /* Never past the edge: a 466-wide module's last column is 465, and
     * x2 |= 3 would reach 467. The controller takes its own full width. */
    if (area->x2 >= {{prefix}}_LCD_HRES) area->x2 = {{prefix}}_LCD_HRES - 1;
    if (area->y2 >= {{prefix}}_LCD_VRES) area->y2 = {{prefix}}_LCD_VRES - 1;
}
