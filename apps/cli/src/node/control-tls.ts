import {
  createHash,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
  X509Certificate,
} from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { Redacted } from "effect";

const VALIDITY_MS = 30 * 24 * 60 * 60 * 1000;
const NOT_BEFORE_SKEW_MS = 5 * 60 * 1000;

export interface ControlTlsMaterial {
  readonly caCertPem: string;
  readonly serverCertPem: string;
  readonly serverKeyPem: Redacted.Redacted;
  readonly clientCertPem: string;
  readonly clientKeyPem: Redacted.Redacted;
}

export interface ControlClientTls {
  readonly caCertPem: string;
  readonly clientCertPem: string;
  readonly clientKeyPem: Redacted.Redacted;
}

// --- Minimal DER encoder (ECDSA P-256 X.509 v3) -------------------------------------------------

const derLength = (size: number): Buffer => {
  if (size < 0x80) return Buffer.from([size]);
  const bytes: Array<number> = [];
  for (let rest = size; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
};

const tlv = (tag: number, value: Buffer): Buffer =>
  Buffer.concat([Buffer.from([tag]), derLength(value.length), value]);

const sequence = (...items: ReadonlyArray<Buffer>): Buffer => tlv(0x30, Buffer.concat(items));
const set = (...items: ReadonlyArray<Buffer>): Buffer => tlv(0x31, Buffer.concat(items));
const explicit = (tag: number, value: Buffer): Buffer => tlv(0xa0 | tag, value);
const implicit = (tag: number, value: Buffer): Buffer => tlv(0x80 | tag, value);
const octets = (value: Buffer): Buffer => tlv(0x04, value);
const utf8 = (value: string): Buffer => tlv(0x0c, Buffer.from(value, "utf8"));
const bool = (value: boolean): Buffer => tlv(0x01, Buffer.from([value ? 0xff : 0x00]));
const bits = (value: Buffer, unused = 0): Buffer =>
  tlv(0x03, Buffer.concat([Buffer.from([unused]), value]));

const integer = (value: Buffer): Buffer => {
  let start = 0;
  while (start < value.length - 1 && value[start] === 0) start += 1;
  const trimmed = value.subarray(start);
  const first = trimmed[0] ?? 0;
  return tlv(0x02, first >= 0x80 ? Buffer.concat([Buffer.from([0]), trimmed]) : trimmed);
};

const oid = (dotted: string): Buffer => {
  const [first = 0, second = 0, ...rest] = dotted.split(".").map(Number);
  const body: Array<number> = [first * 40 + second];
  for (const arc of rest) {
    const chunk: Array<number> = [arc & 0x7f];
    for (let value = Math.floor(arc / 128); value > 0; value = Math.floor(value / 128)) {
      chunk.unshift(0x80 | (value & 0x7f));
    }
    body.push(...chunk);
  }
  return tlv(0x06, Buffer.from(body));
};

const asn1Time = (at: Date): Buffer => {
  const iso = at.toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return at.getUTCFullYear() < 2050
    ? tlv(0x17, Buffer.from(`${iso.slice(2)}Z`, "ascii"))
    : tlv(0x18, Buffer.from(`${iso}Z`, "ascii"));
};

const ECDSA_WITH_SHA256 = sequence(oid("1.2.840.10045.4.3.2"));

const extension = (id: string, critical: boolean, value: Buffer): Buffer =>
  sequence(oid(id), ...(critical ? [bool(true)] : []), octets(value));

const pemEncode = (label: string, der: Buffer): string =>
  `-----BEGIN ${label}-----\n${(der.toString("base64").match(/.{1,64}/g) ?? []).join("\n")}\n-----END ${label}-----\n`;

const exportPrivateKeyPem = (key: KeyObject): string => {
  const exported = key.export({ type: "pkcs8", format: "pem" });
  return typeof exported === "string" ? exported : exported.toString("utf8");
};

const subjectPublicKeyBits = (spki: Buffer): Buffer => {
  const bitString = spki.subarray(spki.length - 68);
  if (bitString[0] !== 0x03 || bitString[1] !== 0x42) {
    throw new Error("Unexpected P-256 SubjectPublicKeyInfo layout.");
  }
  return bitString.subarray(3);
};

const commonName = (label: string): Buffer =>
  sequence(
    set(sequence(oid("2.5.4.3"), utf8(label.replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 64)))),
    set(sequence(oid("2.5.4.10"), utf8("mend-node"))),
  );

const signCertificate = (input: {
  readonly issuerName: Buffer;
  readonly subjectName: Buffer;
  readonly subjectSpki: Buffer;
  readonly issuerKey: KeyObject;
  readonly notBefore: Date;
  readonly notAfter: Date;
  readonly extensions: ReadonlyArray<Buffer>;
}): string => {
  const tbs = sequence(
    explicit(0, integer(Buffer.from([2]))),
    integer(Buffer.concat([Buffer.from([0x01]), randomBytes(15)])),
    ECDSA_WITH_SHA256,
    input.issuerName,
    sequence(asn1Time(input.notBefore), asn1Time(input.notAfter)),
    input.subjectName,
    input.subjectSpki,
    explicit(3, sequence(...input.extensions)),
  );
  const signature = sign("sha256", tbs, input.issuerKey);
  return pemEncode("CERTIFICATE", sequence(tbs, ECDSA_WITH_SHA256, bits(signature)));
};

/**
 * Mint an ephemeral per-container mutual-TLS PKI for `sealantd`'s `SEALANT_CONTROL_WSS_*`
 * frontend:
 * - CA (`CA:TRUE, pathlen:0`) — private key is discarded immediately after signing the two leaves.
 * - Server leaf (`serverAuth` EKU ONLY, SAN `DNS:localhost` + `IP:127.0.0.1`) — mounted read-only
 *   into the workspace container. Cannot pass `WebPkiClientVerifier`.
 * - Client leaf (`clientAuth` EKU ONLY) — kept strictly on the host in `mend node`'s private state.
 */
export const generateControlTlsMaterial = (scope: string): ControlTlsMaterial => {
  const now = Date.now();
  const notBefore = new Date(now - NOT_BEFORE_SKEW_MS);
  const notAfter = new Date(now + VALIDITY_MS);

  const caPair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const caSpki = caPair.publicKey.export({ type: "spki", format: "der" });
  const caKeyId = createHash("sha256")
    .update(subjectPublicKeyBits(caSpki))
    .digest()
    .subarray(0, 20);
  const caName = commonName(`mend-node-ca-${scope}`);

  const caCertPem = signCertificate({
    issuerName: caName,
    subjectName: caName,
    subjectSpki: caSpki,
    issuerKey: caPair.privateKey,
    notBefore,
    notAfter,
    extensions: [
      // BasicConstraints: CA:TRUE, pathlen:0
      extension("2.5.29.19", true, sequence(bool(true), integer(Buffer.from([0])))),
      // KeyUsage: keyCertSign | cRLSign
      extension("2.5.29.15", true, bits(Buffer.from([0x06]), 1)),
      // SubjectKeyIdentifier
      extension("2.5.29.14", false, octets(caKeyId)),
    ],
  });

  // Server leaf: serverAuth ONLY, SAN DNS:localhost + IP:127.0.0.1
  const serverPair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const serverSpki = serverPair.publicKey.export({ type: "spki", format: "der" });
  const serverKeyId = createHash("sha256")
    .update(subjectPublicKeyBits(serverSpki))
    .digest()
    .subarray(0, 20);
  const serverCertPem = signCertificate({
    issuerName: caName,
    subjectName: commonName(`mend-node-srv-${scope}`),
    subjectSpki: serverSpki,
    issuerKey: caPair.privateKey,
    notBefore,
    notAfter,
    extensions: [
      // BasicConstraints: CA:FALSE
      extension("2.5.29.19", true, sequence()),
      // KeyUsage: digitalSignature
      extension("2.5.29.15", true, bits(Buffer.from([0x80]), 7)),
      // ExtKeyUsage: id-kp-serverAuth ONLY
      extension("2.5.29.37", true, sequence(oid("1.3.6.1.5.5.7.3.1"))),
      // SubjectAltName: DNS:localhost, IP:127.0.0.1
      extension(
        "2.5.29.17",
        false,
        sequence(
          implicit(2, Buffer.from("localhost", "ascii")),
          implicit(7, Buffer.from([127, 0, 0, 1])),
        ),
      ),
      // SubjectKeyIdentifier & AuthorityKeyIdentifier
      extension("2.5.29.14", false, octets(serverKeyId)),
      extension("2.5.29.35", false, sequence(implicit(0, caKeyId))),
    ],
  });

  // Client leaf: clientAuth ONLY
  const clientPair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const clientSpki = clientPair.publicKey.export({ type: "spki", format: "der" });
  const clientKeyId = createHash("sha256")
    .update(subjectPublicKeyBits(clientSpki))
    .digest()
    .subarray(0, 20);
  const clientCertPem = signCertificate({
    issuerName: caName,
    subjectName: commonName(`mend-node-cli-${scope}`),
    subjectSpki: clientSpki,
    issuerKey: caPair.privateKey,
    notBefore,
    notAfter,
    extensions: [
      // BasicConstraints: CA:FALSE
      extension("2.5.29.19", true, sequence()),
      // KeyUsage: digitalSignature
      extension("2.5.29.15", true, bits(Buffer.from([0x80]), 7)),
      // ExtKeyUsage: id-kp-clientAuth ONLY
      extension("2.5.29.37", true, sequence(oid("1.3.6.1.5.5.7.3.2"))),
      // SubjectKeyIdentifier & AuthorityKeyIdentifier
      extension("2.5.29.14", false, octets(clientKeyId)),
      extension("2.5.29.35", false, sequence(implicit(0, caKeyId))),
    ],
  });

  // Sanity-check generated certs with Node's OpenSSL verifier.
  const caX509 = new X509Certificate(caCertPem);
  if (
    !new X509Certificate(serverCertPem).verify(caX509.publicKey) ||
    !new X509Certificate(clientCertPem).verify(caX509.publicKey)
  ) {
    throw new Error("Generated control TLS leaf failed CA signature verification.");
  }

  return {
    caCertPem,
    serverCertPem,
    serverKeyPem: Redacted.make(exportPrivateKeyPem(serverPair.privateKey)),
    clientCertPem,
    clientKeyPem: Redacted.make(exportPrivateKeyPem(clientPair.privateKey)),
  };
};

const writeSecretFile = (filePath: string, contents: string, mode: number): void => {
  const tmpPath = `${filePath}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, contents, { encoding: "utf8", mode, flag: "wx" });
    fs.chmodSync(tmpPath, mode);
    fs.renameSync(tmpPath, filePath);
    fs.chmodSync(filePath, mode);
  } catch (error) {
    fs.rmSync(tmpPath, { force: true });
    throw error;
  }
};

/** Stage server TLS files (mounted into the container) and private client TLS files (host-only). */
export const stageControlTlsFiles = (input: {
  readonly serverDir: string;
  readonly clientDir: string;
  readonly material: ControlTlsMaterial;
}): ControlClientTls => {
  writeSecretFile(path.join(input.serverDir, "ca.pem"), input.material.caCertPem, 0o644);
  writeSecretFile(path.join(input.serverDir, "server.pem"), input.material.serverCertPem, 0o644);
  writeSecretFile(
    path.join(input.serverDir, "server.key"),
    Redacted.value(input.material.serverKeyPem),
    0o600,
  );
  writeSecretFile(path.join(input.clientDir, "ca.pem"), input.material.caCertPem, 0o600);
  writeSecretFile(path.join(input.clientDir, "client.pem"), input.material.clientCertPem, 0o600);
  writeSecretFile(
    path.join(input.clientDir, "client.key"),
    Redacted.value(input.material.clientKeyPem),
    0o600,
  );
  return {
    caCertPem: input.material.caCertPem,
    clientCertPem: input.material.clientCertPem,
    clientKeyPem: input.material.clientKeyPem,
  };
};

/** Read previously staged host-side client TLS material (for container recovery/reconnect). */
export const readStagedClientTls = (clientDir: string): ControlClientTls | undefined => {
  try {
    const caCertPem = fs.readFileSync(path.join(clientDir, "ca.pem"), "utf8");
    const clientCertPem = fs.readFileSync(path.join(clientDir, "client.pem"), "utf8");
    const clientKeyPem = Redacted.make(fs.readFileSync(path.join(clientDir, "client.key"), "utf8"));
    return { caCertPem, clientCertPem, clientKeyPem };
  } catch {
    return undefined;
  }
};
