import { config } from '@/lib/config';
import { ImageResponse } from 'next/og';

export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';
export const alt = config.appName;

// Default social card: the configured app name and description on a plain background
export default function OpengraphImage() {
  return new ImageResponse(
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'center',
        padding: 80,
        background: '#2c2c2c',
        color: '#ffffff',
      }}
    >
      <div style={{ fontSize: 84, fontWeight: 700 }}>{config.appName}</div>
      <div style={{ fontSize: 36, marginTop: 24, color: '#d4d4d4' }}>
        {config.appDescription}
      </div>
    </div>,
    size,
  );
}
