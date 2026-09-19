import crypto from "node:crypto";

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

/**
 * Minimal AWS SigV4 request signer (no SDK dependency).
 * Signs JSON-body POSTs / empty GETs against a single host/path.
 */
export function signRequest(
  creds: AwsCredentials,
  opts: { method: string; host: string; path: string; region: string; service: string; body?: string },
): Record<string, string> {
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = crypto.createHash("sha256").update(opts.body ?? "").digest("hex");

  const headers: Record<string, string> = {
    host: opts.host,
    "x-amz-date": amzDate,
    "x-amz-content-sha256": payloadHash,
  };
  if (creds.sessionToken) headers["x-amz-security-token"] = creds.sessionToken;

  const sortedNames = Object.keys(headers).sort();
  const canonicalHeaders = sortedNames.map((n) => `${n}:${headers[n]}\n`).join("");
  const signedHeaders = sortedNames.join(";");

  const canonicalRequest = [
    opts.method,
    opts.path,
    "", // no query string support needed
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${opts.region}/${opts.service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    crypto.createHash("sha256").update(canonicalRequest).digest("hex"),
  ].join("\n");

  let key = crypto.createHmac("sha256", "AWS4" + creds.secretAccessKey).update(dateStamp).digest();
  for (const part of [opts.region, opts.service, "aws4_request"]) {
    key = crypto.createHmac("sha256", key).update(part).digest();
  }
  const signature = crypto.createHmac("sha256", key).update(stringToSign).digest("hex");

  return {
    ...headers,
    Authorization:
      `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}
