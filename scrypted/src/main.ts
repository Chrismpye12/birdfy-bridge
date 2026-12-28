import sdk, {
  Camera, DeviceProvider, FFmpegInput, MediaObject, MotionSensor, RequestPictureOptions, ResponseMediaStreamOptions,
  ScryptedDeviceBase, ScryptedDeviceType, ScryptedInterface, Setting, Settings, SettingValue, VideoCamera,
} from '@scrypted/sdk';

const { deviceManager, mediaManager } = sdk;
const MOTION_MS = 10_000;
const RETRY_MS = 15_000;
const SILENCE_MS = 60_000; // the bridge sends a sign of life every 20 seconds

function parseLink(raw: string) {
  const url = URL.canParse(raw) ? new URL(raw) : undefined;
  const key = url?.searchParams.get('key');
  if (!url || !/^https?:$/.test(url.protocol) || !key) throw new Error('That is not a connection link from the Birdfy Bridge page');
  return { base: url.origin, key };
}

interface BridgeCamera { id: string; name: string; model: string }

class BirdfyCamera extends ScryptedDeviceBase implements Camera, VideoCamera, MotionSensor {
  private motionTimer?: NodeJS.Timeout;

  constructor(private provider: BirdfyProvider, nativeId: string) {
    super(nativeId);
    this.motionDetected = false;
  }

  motion() {
    this.motionDetected = true;
    clearTimeout(this.motionTimer);
    this.motionTimer = setTimeout(() => (this.motionDetected = false), MOTION_MS);
  }

  // Shows the latest visit. It never wakes the camera.
  async takePicture(options?: RequestPictureOptions): Promise<MediaObject> {
    const { width, height } = options?.picture || {};
    const res = await this.provider.request(`/still/${this.nativeId}.jpg${width && height ? `?w=${width}&h=${height}` : ''}`);
    return mediaManager.createMediaObject(Buffer.from(await res.arrayBuffer()), 'image/jpeg');
  }

  async getPictureOptions() {
    return [];
  }

  async getVideoStreamOptions(): Promise<ResponseMediaStreamOptions[]> {
    return [{
      id: 'live',
      name: 'Live',
      container: 'mpegts',
      // "cloud" keeps Scrypted from streaming all day in the background, which would drain the camera's battery.
      source: 'cloud',
      video: { codec: 'h264' },
      audio: null as any, // Birdfy sound isn't bridged
    }];
  }

  async getVideoStream(): Promise<MediaObject> {
    const { base, key } = this.provider.link();
    const url = `${base}/live/${this.nativeId}.ts`;
    const input: FFmpegInput = {
      url,
      container: 'mpegts',
      mediaStreamOptions: (await this.getVideoStreamOptions())[0],
      inputArguments: [
        '-analyzeduration', '1000000', '-probesize', '500000',
        '-headers', `Authorization: Bearer ${key}\r\n`, '-f', 'mpegts', '-i', url,
      ],
    };
    return mediaManager.createFFmpegMediaObject(input);
  }
}

class BirdfyProvider extends ScryptedDeviceBase implements DeviceProvider, Settings {
  private cameras = new Map<string, BirdfyCamera>();
  private generation = 0;
  private abort?: AbortController;

  constructor(nativeId?: string) {
    super(nativeId);
    this.restart();
  }

  link() {
    const raw = this.storage.getItem('link');
    if (!raw) throw new Error('Paste the connection link from the Birdfy Bridge page into this plugin\'s settings');
    return parseLink(raw);
  }

  async request(path: string, signal: AbortSignal = AbortSignal.timeout(15_000)) {
    const { base, key } = this.link();
    const res = await fetch(base + path, { headers: { Authorization: `Bearer ${key}` }, signal });
    if (!res.ok) throw new Error(res.status === 401 ? 'The Birdfy Bridge refused the connection link' : `The Birdfy Bridge answered HTTP ${res.status}`);
    return res;
  }

  private restart() {
    this.abort?.abort();
    const generation = ++this.generation;
    if (!this.storage.getItem('link')) {
      this.console.log('Waiting for a connection link in the settings');
      return;
    }
    (async () => {
      while (generation === this.generation) {
        try {
          await this.discover();
          await this.listen();
        } catch (e) {
          if (generation === this.generation) this.console.warn('Birdfy Bridge:', (e as Error).message);
        }
        await new Promise((r) => setTimeout(r, RETRY_MS));
      }
    })();
  }

  private async discover() {
    const cameras: BridgeCamera[] = await (await this.request('/cameras')).json() as BridgeCamera[];
    await deviceManager.onDevicesChanged({
      devices: cameras.map((c) => ({
        nativeId: c.id,
        name: c.name,
        type: ScryptedDeviceType.Camera,
        interfaces: [ScryptedInterface.Camera, ScryptedInterface.VideoCamera, ScryptedInterface.MotionSensor],
        info: { manufacturer: 'Birdfy', model: c.model },
      })),
    });
    this.console.log(`Connected, ${cameras.length} camera(s)`);
  }

  // Visits arrive over one long-lived connection.
  private async listen() {
    const abort = (this.abort = new AbortController());
    let watchdog = setTimeout(() => abort.abort(), SILENCE_MS);
    try {
      const res = await this.request('/events', abort.signal);
      const decoder = new TextDecoder();
      let text = '';
      for await (const chunk of res.body as any as AsyncIterable<Uint8Array>) {
        clearTimeout(watchdog);
        watchdog = setTimeout(() => abort.abort(), SILENCE_MS);
        text += decoder.decode(chunk, { stream: true });
        const messages = text.split('\n\n');
        text = messages.pop()!;
        for (const m of messages) {
          if (!m.startsWith('data: ')) continue;
          const visit = JSON.parse(m.slice(6)) as { camera: string; species?: string };
          this.console.log('Visit:', visit.species || 'unknown bird');
          (await this.getDevice(visit.camera)).motion();
        }
      }
    } finally {
      clearTimeout(watchdog);
    }
  }

  async getDevice(nativeId: string) {
    let camera = this.cameras.get(nativeId);
    if (!camera) this.cameras.set(nativeId, (camera = new BirdfyCamera(this, nativeId)));
    return camera;
  }

  async releaseDevice(_id: string, nativeId: string) {
    this.cameras.delete(nativeId);
  }

  async getSettings(): Promise<Setting[]> {
    return [{
      key: 'link',
      title: 'Connection link',
      description: 'Copy it from the Birdfy page in Home Assistant.',
      type: 'password',
      value: this.storage.getItem('link') || '',
    }];
  }

  async putSetting(key: string, value: SettingValue) {
    if (key !== 'link') return;
    const link = String(value || '').trim();
    if (link) parseLink(link); // tells the user at once if it isn't one
    this.storage.setItem('link', link);
    this.restart();
    this.onDeviceEvent(ScryptedInterface.Settings, undefined);
  }
}

export default BirdfyProvider;
