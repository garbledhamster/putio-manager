import type { MediaProviderInput, MediaProviderName } from "../media";

// Use protected read endpoints. Neither check requests a download or consumes subtitle quota.
export async function checkMediaProvider(
  provider: MediaProviderName, credentials: MediaProviderInput, transport: typeof fetch, shutdown: AbortSignal,
): Promise<{ verified: boolean; message: string }> {
  const isMetadata = provider === "tmdb";
  const credential = isMetadata ? credentials.tmdbToken : credentials.openSubtitlesKey;
  if (!credential) return { verified: false, message: "Save a credential on this engine first." };
  const url = isMetadata ? "https://api.themoviedb.org/3/authentication"
    : "https://api.opensubtitles.com/api/v1/subtitles?tmdb_id=11&type=movie&languages=en&page=1";
  const headers: Record<string, string> = isMetadata ? { Authorization: `Bearer ${credential}` }
    : { "Api-Key": credential, "User-Agent": "PutioManager v2.3.0" };
  try {
    const response = await transport(url, {
      headers: { ...headers, Accept: "application/json" }, redirect: "error",
      signal: AbortSignal.any([shutdown, AbortSignal.timeout(10000)]),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return { verified: false, message: [401, 403].includes(response.status)
        ? "The provider rejected the credential. Check the saved value." : "The provider is unavailable. Try again." };
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.length;
        if (size > 1024 * 1024) {
          await reader.cancel();
          throw new Error("Unexpected provider response.");
        }
        chunks.push(part.value);
      }
    } finally { reader.releaseLock(); }
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const verified = isMetadata ? value?.success === true : Array.isArray(value?.data) && Number.isSafeInteger(value?.total_count);
    return { verified, message: verified ? "Connection verified." : "The provider returned an unexpected response." };
  } catch { return { verified: false, message: "Could not verify this connection. Check the connection and try again." }; }
}
