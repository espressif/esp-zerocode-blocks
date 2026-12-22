// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/** A token's well-known lead: GitHub, GitLab, Slack, Stripe, OpenAI,
 *  Google, AWS, JWTs, SendGrid, Hugging Face, npm, PyPI, Shopify,
 *  DigitalOcean, Meta. It misses every credential without one. */
const TOKEN_LEAD = /(?:^|[^A-Za-z0-9])(?:gh[pousr]_|github_pat_|glpat-|xox[abeprs]-|xapp-|sk-|sk_live_|sk_test_|rk_live_|pk_live_|AIza|ya29\.|AKIA|ASIA|eyJ|SG\.|hf_|npm_|pypi-|shpat_|dop_v1_|EAA)[A-Za-z0-9_\-.]{8,}/

export function looksLikeCredential(text: string): boolean {
  return TOKEN_LEAD.test(text)
}

/** Whether a header or query parameter of this name carries a credential. */
export function namesCredential(name: string): boolean {
  return /secret|passw|cookie|authorization|^(?:key|token|sig)$|(?:api|access|auth|private)[_-]?(?:key|token)/i.test(name)
}
