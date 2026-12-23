/**
 * Google's endpoints, or the local simulator (tools/play-simulator) when
 * PLAY_SIMULATOR_URL is set. The override is ignored in production builds, so a
 * stray variable can never send a customer's key anywhere but Google.
 */
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'
const GOOGLE_API_BASE = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications'

export function playEndpoints(): { tokenUrl: string; apiBase: string } {
    const simulator = process.env.NODE_ENV === 'production' ? undefined : process.env.PLAY_SIMULATOR_URL
    if (!simulator) return { tokenUrl: GOOGLE_TOKEN_URL, apiBase: GOOGLE_API_BASE }
    return { tokenUrl: `${simulator}/token`, apiBase: `${simulator}/androidpublisher/v3/applications` }
}
