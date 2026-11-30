# The display_* slots render into app_display.cpp; a qr widget encodes with espressif/qrcode.
list(APPEND app_display_PRIV_REQUIRES espressif__qrcode)
