import { execFile } from "node:child_process"
import { randomBytes } from "node:crypto"
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import {
  defaultLocalSigningIdentity,
  listCodesigningIdentities,
} from "../../src/desktop/app-signing.ts"

const exec = promisify(execFile)

/**
 * Creates a self-signed code-signing identity inside the test file's isolated
 * HOME keychain so real codesign contracts run without touching the host user's
 * keychain or skipping in CI.
 */
export async function ensureIsolatedTestSigningIdentity(
  name = defaultLocalSigningIdentity,
): Promise<string> {
  const home = process.env.HOME
  if (!home?.startsWith(tmpdir()))
    throw new Error(
      "Test signing fixture requires an isolated HOME inside tmpdir().",
    )
  const existing = (await listCodesigningIdentities()).find(
    (entry) =>
      entry.name === name &&
      (!entry.failure || entry.failure === "(CSSMERR_TP_NOT_TRUSTED)"),
  )
  if (existing) return existing.fingerprint

  const keychainsDir = join(home, "Library", "Keychains")
  const preferencesDir = join(home, "Library", "Preferences")
  await mkdir(keychainsDir, { recursive: true })
  await mkdir(preferencesDir, { recursive: true })
  const keychain = join(keychainsDir, "test-signing.keychain-db")
  const keychainPassword = randomBytes(24).toString("hex")
  await exec("/usr/bin/security", [
    "create-keychain",
    "-p",
    keychainPassword,
    keychain,
  ])
  await exec("/usr/bin/security", [
    "unlock-keychain",
    "-p",
    keychainPassword,
    keychain,
  ])
  await exec("/usr/bin/security", [
    "list-keychains",
    "-d",
    "user",
    "-s",
    keychain,
  ])
  await exec("/usr/bin/security", [
    "default-keychain",
    "-d",
    "user",
    "-s",
    keychain,
  ])

  const scratch = await mkdtemp(join(tmpdir(), "yakitori-test-cert-"))
  await chmod(scratch, 0o700)
  try {
    const key = join(scratch, "private.pem")
    const certificate = join(scratch, "certificate.pem")
    const archive = join(scratch, "identity.p12")
    const archivePassword = randomBytes(24).toString("hex")
    await exec("/usr/bin/openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-sha256",
      "-days",
      "30",
      "-subj",
      `/CN=${name}/`,
      "-keyout",
      key,
      "-out",
      certificate,
      "-addext",
      "basicConstraints=critical,CA:false",
      "-addext",
      "keyUsage=critical,digitalSignature",
      "-addext",
      "extendedKeyUsage=critical,codeSigning",
    ])
    await chmod(key, 0o600)
    await exec(
      "/usr/bin/openssl",
      [
        "pkcs12",
        "-export",
        "-inkey",
        key,
        "-in",
        certificate,
        "-name",
        name,
        "-out",
        archive,
        "-passout",
        "env:YAKITORI_TEST_P12_PASSWORD",
      ],
      { env: { ...process.env, YAKITORI_TEST_P12_PASSWORD: archivePassword } },
    )
    await exec("/usr/bin/security", [
      "import",
      archive,
      "-k",
      keychain,
      "-P",
      archivePassword,
      "-x",
      "-T",
      "/usr/bin/codesign",
    ])
    await exec("/usr/bin/security", [
      "set-key-partition-list",
      "-S",
      "apple-tool:,apple:,codesign:",
      "-s",
      "-k",
      keychainPassword,
      keychain,
    ])
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }

  const created = (await listCodesigningIdentities()).find(
    (entry) =>
      entry.name === name &&
      (!entry.failure || entry.failure === "(CSSMERR_TP_NOT_TRUSTED)"),
  )
  if (!created)
    throw new Error(`Could not create isolated signing identity "${name}".`)
  return created.fingerprint
}
