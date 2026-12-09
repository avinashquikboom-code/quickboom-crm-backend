import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';

@Injectable()
export class AsteriskAriClient {
  private readonly logger = new Logger(AsteriskAriClient.name);

  private getConfig() {
    const baseUrl = (process.env.ASTERISK_ARI_URL || 'http://127.0.0.1:8088/ari').replace(/\/+$/, '');
    const username = process.env.ASTERISK_ARI_USERNAME || '';
    const password = process.env.ASTERISK_ARI_PASSWORD || '';
    return { baseUrl, username, password };
  }

  private authHeader(username: string, password: string): Record<string, string> {
    if (!username || !password) return {};
    const token = Buffer.from(`${username}:${password}`).toString('base64');
    return { Authorization: `Basic ${token}` };
  }

  async ping(): Promise<{ reachable: boolean; version?: string; error?: string }> {
    const { baseUrl, username, password } = this.getConfig();
    if (!username || !password) {
      return {
        reachable: false,
        error: 'ASTERISK_ARI_USERNAME and ASTERISK_ARI_PASSWORD are not configured in backend environment.',
      };
    }
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      const res = await fetch(`${baseUrl}/asterisk/info`, {
        headers: this.authHeader(username, password),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) {
        return { reachable: false, error: `ARI responded with HTTP ${res.status}` };
      }
      const info: any = await res.json();
      return { reachable: true, version: info?.system?.version || 'Asterisk ARI Connected' };
    } catch (err: any) {
      return {
        reachable: false,
        error: err?.message || 'Unable to connect to private Asterisk ARI endpoint.',
      };
    }
  }

  async originateCall(params: {
    endpoint: string;
    extension: string;
    context?: string;
    callerId?: string;
    variables?: Record<string, string>;
  }): Promise<{ channelId: string }> {
    const { baseUrl, username, password } = this.getConfig();
    if (!username || !password) {
      throw new ServiceUnavailableException(
        'Asterisk ARI credentials are not configured. Deploy Asterisk EC2 service and set ASTERISK_ARI_USERNAME/PASSWORD.',
      );
    }

    const url = new URL(`${baseUrl}/channels`);
    url.searchParams.set('endpoint', params.endpoint);
    url.searchParams.set('extension', params.extension);
    url.searchParams.set('context', params.context || 'to-sip-trunk');
    if (params.callerId) url.searchParams.set('callerId', params.callerId);

    const res = await fetch(url.toString(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...this.authHeader(username, password),
      },
      body: JSON.stringify({ variables: params.variables || {} }),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      this.logger.error(`[ARI_ORIGINATE_FAILED] status=${res.status} body=${text}`);
      throw new ServiceUnavailableException(`Asterisk failed to originate call (HTTP ${res.status}).`);
    }

    const channel: any = await res.json();
    return { channelId: channel.id };
  }

  async controlChannel(channelId: string, action: 'hangup' | 'hold' | 'unhold' | 'mute' | 'unmute') {
    const { baseUrl, username, password } = this.getConfig();
    if (!username || !password || !channelId) return;

    const method = action === 'hangup' || action === 'unhold' || action === 'unmute' ? 'DELETE' : 'POST';
    const suffix =
      action === 'hangup'
        ? ''
        : action === 'hold' || action === 'unhold'
        ? '/hold'
        : '/mute?direction=in';

    await fetch(`${baseUrl}/channels/${encodeURIComponent(channelId)}${suffix}`, {
      method,
      headers: this.authHeader(username, password),
    }).catch((err) => this.logger.warn(`[ARI_CONTROL_WARN] action=${action} err=${err?.message}`));
  }
}
