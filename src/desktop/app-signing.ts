import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

const exec = promisify(execFile)

export const defaultLocalSigningIdentity = "Yakitori Local Development"

export const nativeHelperBundles = {
  computer: "Contents/Resources/computer/Yakitori Computer.app",
  speech: "Contents/Resources/speech/Yakitori Speech.app",
} as const

export type ParsedSigningIdentity = Readonly<{
  fingerprint: string
  name: string
  failure?: string
}>

export type SigningIdentity =
  | Readonly<{ kind: "adhoc"; argument: "-" }>
  | Readonly<{
      kind: "certificate"
      fingerprint: string
      name: string
      argument: string
    }>

export type BundleSignatureInfo = Readonly<{
  designatedRequirement?: string
  certificateFingerprint?: string
}>

const sha1FingerprintPattern = /^[a-fA-F0-9]{40}$/

export function isSha1Fingerprint(value: string): boolean {
  return sha1FingerprintPattern.test(value)
}

export function isCdhashRequirement(requirement: string | undefined): boolean {
  return requirement === undefined || /\bcdhash\b/i.test(requirement)
}

export function parseCodesigningIdentities(
  stdout: string,
): readonly ParsedSigningIdentity[] {
  const seen = new Set<string>()
  const identities: ParsedSigningIdentity[] = []
  for (const match of stdout.matchAll(
    /^\s*\d+\)\s+([A-Fa-f0-9]{40})\s+"([^"]+)"(.*)$/gm,
  )) {
    const fingerprint = match[1]?.toUpperCase()
    const name = match[2]
    const failure = match[3]?.trim()
    if (!fingerprint || !name || seen.has(fingerprint)) continue
    seen.add(fingerprint)
    identities.push({
      fingerprint,
      name,
      ...(failure ? { failure } : {}),
    })
  }
  return identities
}

export function resolveConfiguredSigningIdentity(
  identities: readonly ParsedSigningIdentity[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): SigningIdentity {
  const explicit = env.YAKITORI_CODESIGN_IDENTITY
  let selector: string
  if (explicit !== undefined) {
    selector = explicit.trim()
    if (!selector)
      throw new Error("YAKITORI_CODESIGN_IDENTITY must not be empty.")
    if (selector === "-") return { kind: "adhoc", argument: "-" }
  } else if (env.CI === "true") {
    return { kind: "adhoc", argument: "-" }
  } else {
    selector = defaultLocalSigningIdentity
  }

  const normalized = isSha1Fingerprint(selector)
    ? selector.toUpperCase()
    : undefined
  const matches = identities.filter((identity) =>
    normalized !== undefined
      ? identity.fingerprint === normalized
      : identity.name === selector,
  )
  if (matches.length === 0) {
    if (selector === defaultLocalSigningIdentity)
      throw new Error(
        `Local signing identity "${defaultLocalSigningIdentity}" was not found. Run \`pnpm setup:computer-signing\` first, or set YAKITORI_CODESIGN_IDENTITY.`,
      )
    throw new Error(`Signing identity "${selector}" was not found in keychain.`)
  }
  if (matches.length > 1)
    throw new Error(
      `Multiple signing identities match "${selector}"; resolve duplicates in Keychain Access or pass an exact SHA-1 fingerprint via YAKITORI_CODESIGN_IDENTITY.`,
    )
  const selected = matches[0]
  if (!selected) throw new Error(`Signing identity "${selector}" was not found.`)
  // Local self-signed identities are intentionally not globally trusted:
  // codesign pins the leaf certificate in its designated requirement.
  if (selected.failure && selected.failure !== "(CSSMERR_TP_NOT_TRUSTED)")
    throw new Error(
      `Signing identity "${selected.name}" (${selected.fingerprint}) is unusable: ${selected.failure}`,
    )
  return {
    kind: "certificate",
    fingerprint: selected.fingerprint,
    name: selected.name,
    argument: selected.fingerprint,
  }
}

export async function listCodesigningIdentities(): Promise<
  readonly ParsedSigningIdentity[]
> {
  const { stdout } = await exec("/usr/bin/security", [
    "find-identity",
    "-p",
    "codesigning",
  ])
  return parseCodesigningIdentities(stdout)
}

export async function resolveLocalSigningIdentity(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<SigningIdentity> {
  const explicit = env.YAKITORI_CODESIGN_IDENTITY
  if (explicit === undefined && env.CI === "true")
    return { kind: "adhoc", argument: "-" }
  if (explicit !== undefined && explicit.trim() === "-")
    return { kind: "adhoc", argument: "-" }
  return resolveConfiguredSigningIdentity(await listCodesigningIdentities(), env)
}

export async function requireAvailableSigningIdentity(
  fingerprint: string,
): Promise<ParsedSigningIdentity> {
  const normalized = fingerprint.toUpperCase()
  const identities = await listCodesigningIdentities()
  const identity = identities.find((entry) => entry.fingerprint === normalized)
  if (!identity)
    throw new Error(
      `Installed helper signing identity ${normalized} is unavailable; its existing certificate and private key are required.`,
    )
  if (identity.failure && identity.failure !== "(CSSMERR_TP_NOT_TRUSTED)")
    throw new Error(
      `Installed helper signing identity ${normalized} is unusable: ${identity.failure}`,
    )
  return identity
}

export async function readDesignatedRequirement(
  bundlePath: string,
): Promise<string | undefined> {
  const output = await exec("/usr/bin/codesign", ["-d", "-r-", bundlePath])
  return `${output.stdout}\n${output.stderr}`.match(/^designated => (.+)$/m)?.[1]
}

export async function inspectBundleSignature(
  bundlePath: string,
  temporaryDirectory?: string,
): Promise<BundleSignatureInfo> {
  const designatedRequirement = await readDesignatedRequirement(bundlePath)
  const scratch = await mkdtemp(
    join(temporaryDirectory ?? tmpdir(), "yakitori-signature-"),
  )
  const prefix = join(scratch, `cert-${randomUUID()}-`)
  try {
    await exec("/usr/bin/codesign", [
      "-d",
      `--extract-certificates=${prefix}`,
      bundlePath,
    ])
    let certificateFingerprint: string | undefined
    try {
      const certificate = await readFile(`${prefix}0`)
      certificateFingerprint = createHash("sha1")
        .update(certificate)
        .digest("hex")
        .toUpperCase()
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
        throw error
    }
    return {
      ...(designatedRequirement === undefined ? {} : { designatedRequirement }),
      ...(certificateFingerprint === undefined
        ? {}
        : { certificateFingerprint }),
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

export async function signDesktopApplication(
  appPath: string,
  identity = "-",
): Promise<void> {
  const bundles: string[] = []
  async function collect(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const path = join(directory, entry.name)
      await collect(path)
      if (/\.(app|framework|xpc)$/.test(entry.name)) bundles.push(path)
    }
  }
  const contents = await readdir(join(appPath, "Contents"), {
    withFileTypes: true,
  })
  // Signing only the Electron framework tree preserves both native helper identities.
  if (
    contents.some((entry) => entry.name === "Frameworks" && entry.isDirectory())
  )
    await collect(join(appPath, "Contents/Frameworks"))
  try {
    const helperRequirement = (kind: string) =>
      isSha1Fingerprint(identity)
        ? `=identifier "com.yakitori.${kind}" and certificate leaf = H"${identity.toUpperCase()}"`
        : `=identifier "com.yakitori.${kind}"`
    for (const [kind, path] of Object.entries(nativeHelperBundles))
      await exec("/usr/bin/codesign", [
        "--verify",
        "--strict",
        "-R",
        helperRequirement(kind),
        join(appPath, path),
      ])
    for (const bundle of bundles)
      await exec("/usr/bin/codesign", [
        "--force",
        "--sign",
        identity,
        "--timestamp=none",
        bundle,
      ])
    await exec("/usr/bin/codesign", [
      "--force",
      "--sign",
      identity,
      "--timestamp=none",
      "--identifier",
      "com.yakitori.app",
      appPath,
    ])
    await exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", appPath])
    if (identity !== "-") {
      if (isSha1Fingerprint(identity)) {
        await exec("/usr/bin/codesign", [
          "--verify",
          "--strict",
          "-R",
          `=identifier "com.yakitori.app" and certificate leaf = H"${identity.toUpperCase()}"`,
          appPath,
        ])
      }
      const requirement = await readDesignatedRequirement(appPath)
      if (isCdhashRequirement(requirement))
        throw new Error(
          `Expected a certificate-pinned designated requirement for ${appPath}, got ${requirement ?? "none"}.`,
        )
    }
  } catch (error) {
    throw new Error(
      `Application signing failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
}
