// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * WHO BRINGS UP WI-FI, decided once for the whole product.
 *
 * Every framework that can own the radio initialises it in its own
 * app_<fw>_init(), and esp_wifi_init() refuses a second call
 * (ESP_ERR_INVALID_STATE → ESP_ERROR_CHECK abort). Each generator used to
 * derive its own `sharedNet` from its own list, and the lists disagreed:
 * [webui, agents] initialised Wi-Fi twice, and [webui, aws_iot] put the radio
 * in SoftAP mode, so aws_iot deferred to it and waited forever for a station
 * address. One precedence list, highest first; every framework but the first
 * one present runs in shared-network mode.
 *
 * aws_iot emits no generated code: it decides at RUNTIME, two seconds after
 * boot, and defers to anyone who initialised Wi-Fi synchronously. It sits
 * below every codegen owner for that reason, and above webui, whose
 * standalone SoftAP would leave it with no station to wait on.
 *
 * webrtc brings Wi-Fi up only with nothing earlier in the list beside it;
 * otherwise it waits for the owner's IP (its block's network.borrow_sdkconfig).
 * It is a codegen owner, so aws_iot sits below it too.
 *
 * espnow also brings Wi-Fi up, but the registry refuses it beside every
 * framework in this list, so it is not part of the chain.
 */
export const WIFI_OWNER_PRECEDENCE = ['matter', 'rainmaker', 'mqtt', 'agents', 'webrtc', 'aws_iot', 'webui'] as const

/** The frameworks in `present` whose network `name` rides — every one before it
 *  in WIFI_OWNER_PRECEDENCE. A borrower (a framework whose block declares
 *  `network:`) inits after them and takes its block's `network.borrow_sdkconfig`. Empty: `name` owns the network, or is not in the
 *  chain. Framework rules, the generator and the validator all ask here. */
export function networkLenders(name: string, present: readonly string[]): string[] {
  const order: readonly string[] = WIFI_OWNER_PRECEDENCE
  const mine = order.indexOf(name)
  if (mine < 0) return []
  return present.filter(f => f !== name && order.includes(f) && order.indexOf(f) < mine)
}
