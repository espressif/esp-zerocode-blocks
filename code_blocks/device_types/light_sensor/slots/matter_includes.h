#include <esp_matter.h>
/* Cluster/attribute Id constants — esp_matter.h does not include the generated *_ids.h. */
#include <illuminance_measurement_ids.h>
#include <math.h>   /* log10f — Matter log-encodes illuminance */
#include <clusters/illuminance_measurement/integration.h>
