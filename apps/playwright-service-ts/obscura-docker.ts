import http from 'http';

const DOCKER_SOCKET = process.env.DOCKER_SOCKET || '/var/run/docker.sock';
const DOCKER_API = '/v1.41';
const LABEL = 'firecrawl.obscura';
const LABEL_VALUE = 'ephemeral';

const image = process.env.OBSCURA_IMAGE || 'h4ckf0r0day/obscura:latest';
const network = process.env.OBSCURA_NETWORK || 'firecrawl_backend';
const memoryMb = Math.max(
  64,
  Number.parseInt(process.env.OBSCURA_MEMORY_MB ?? '200', 10) || 200,
);
const cpus = Math.max(
  0.1,
  Number.parseFloat(process.env.OBSCURA_CPUS ?? '0.5') || 0.5,
);

export type EphemeralObscura = {
  id: string;
  name: string;
  endpoint: string;
};

const live = new Map<string, EphemeralObscura>();

function proxyUrl(): string {
  const raw =
    process.env.OBSCURA_PROXY ||
    process.env.PROXY_SERVER ||
    'http://host.docker.internal:7897';
  return raw.includes('://') ? raw : `http://${raw}`;
}

function dockerRequest(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const payload =
    body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: DOCKER_SOCKET,
        path,
        method,
        headers: payload
          ? {
              'Content-Type': 'application/json',
              'Content-Length': payload.length,
            }
          : {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          if (!raw) {
            resolve({ status: res.statusCode || 0, body: null });
            return;
          }
          try {
            resolve({ status: res.statusCode || 0, body: JSON.parse(raw) });
          } catch {
            resolve({ status: res.statusCode || 0, body: raw });
          }
        });
      },
    );
    req.on('error', reject);
    if (payload) req.end(payload);
    else req.end();
  });
}

function dockerError(action: string, status: number, body: any): Error {
  const message =
    body && typeof body === 'object' && typeof body.message === 'string'
      ? body.message
      : typeof body === 'string'
        ? body
        : JSON.stringify(body);
  return new Error(`Docker ${action} failed (${status}): ${message}`);
}

export async function assertDockerReachable(): Promise<void> {
  const version = await dockerRequest('GET', `${DOCKER_API}/version`);
  if (version.status !== 200) {
    throw dockerError('version', version.status, version.body);
  }
}

export function listEphemeralObscura(): EphemeralObscura[] {
  return [...live.values()];
}

export async function reapEphemeralObscura(): Promise<number> {
  const filters = encodeURIComponent(
    JSON.stringify({ label: [`${LABEL}=${LABEL_VALUE}`] }),
  );
  const listed = await dockerRequest(
    'GET',
    `${DOCKER_API}/containers/json?all=1&filters=${filters}`,
  );
  if (listed.status !== 200 || !Array.isArray(listed.body)) {
    throw dockerError('list ephemeral containers', listed.status, listed.body);
  }
  await Promise.all(
    listed.body.map((container: { Id?: string }) =>
      container.Id ? removeEphemeralObscura(container.Id) : Promise.resolve(),
    ),
  );
  return listed.body.length;
}

async function waitForCdp(endpoint: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  let lastError = 'CDP did not answer';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${endpoint}/json/version`);
      if (response.ok) {
        const body = (await response.json()) as {
          webSocketDebuggerUrl?: string;
        };
        if (body.webSocketDebuggerUrl) return;
      } else {
        lastError = `HTTP ${response.status}`;
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Obscura CDP not ready at ${endpoint}: ${lastError}`);
}

export async function startEphemeralObscura(): Promise<EphemeralObscura> {
  const name = `obscura-eph-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  const created = await dockerRequest(
    'POST',
    `${DOCKER_API}/containers/create?name=${name}`,
    {
      Image: image,
      Cmd: [
        '--stealth',
        'serve',
        '--port',
        '9222',
        '--host',
        '0.0.0.0',
        '--proxy',
        proxyUrl(),
        '--allow-private-network',
      ],
      Labels: { [LABEL]: LABEL_VALUE },
      HostConfig: {
        Memory: memoryMb * 1024 * 1024,
        MemorySwap: memoryMb * 1024 * 1024,
        NanoCpus: Math.round(cpus * 1e9),
        NetworkMode: network,
        ExtraHosts: ['host.docker.internal:host-gateway'],
        RestartPolicy: { Name: 'no' },
        LogConfig: {
          Type: 'json-file',
          Config: { 'max-size': '5m', 'max-file': '1' },
        },
      },
    },
  );
  if (created.status !== 201 || !created.body?.Id) {
    throw dockerError(`create ${name}`, created.status, created.body);
  }

  const id = created.body.Id as string;
  const started = await dockerRequest(
    'POST',
    `${DOCKER_API}/containers/${id}/start`,
  );
  if (started.status !== 204 && started.status !== 200) {
    await removeEphemeralObscura(id);
    throw dockerError(`start ${name}`, started.status, started.body);
  }

  const endpoint = `http://${name}:9222`;
  try {
    await waitForCdp(endpoint);
  } catch (error) {
    await removeEphemeralObscura(id);
    throw error;
  }

  const record = { id, name, endpoint };
  live.set(id, record);
  console.log(
    `Started ephemeral Obscura ${name} (${live.size} running, ${memoryMb}MiB / ${cpus} CPU)`,
  );
  return record;
}

export async function removeEphemeralObscura(id: string): Promise<void> {
  const known = live.get(id);
  live.delete(id);
  try {
    // force=1 SIGKILLs. A graceful stop waits out the timeout while the page
    // is still open, which keeps the claim slot and the memory for ~2s.
    const removed = await dockerRequest(
      'DELETE',
      `${DOCKER_API}/containers/${id}?force=1`,
    );
    if (
      removed.status !== 204 &&
      removed.status !== 200 &&
      removed.status !== 404
    ) {
      console.warn(
        `Removing Obscura ${known?.name ?? id} failed`,
        removed.status,
        removed.body,
      );
      return;
    }
  } catch (error) {
    console.warn(
      `Removing Obscura ${known?.name ?? id} failed`,
      error instanceof Error ? error.message : error,
    );
    return;
  }
  if (known) {
    console.log(`Removed ephemeral Obscura ${known.name}`);
  }
}
