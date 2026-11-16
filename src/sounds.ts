/**
 * The M91 alert sounds as files on disk, for apps that bundle them: Electron,
 * Node, or a build step that copies them into a mobile app.
 *
 *   import { soundFiles } from '@msg91comm/m91/sounds';
 *   new Audio(`file://${soundFiles.m91_alert.mp3}`)
 *
 * Node and Electron only (it reads the package's own location). In a browser
 * use M91_SOUNDS from the main export, which are hosted URLs.
 *
 * `.mp3` plays everywhere; `.caf` is the iOS notification format.
 */
import { fileURLToPath } from 'node:url';

const file = (name: string) => fileURLToPath(new URL(`../../sounds/${name}`, import.meta.url));

export const soundFiles = {
  m91_alert: { mp3: file('m91_alert.mp3'), caf: file('m91_alert.caf') },
  m91_alert_still_waiting: {
    mp3: file('m91_alert_still_waiting.mp3'),
    caf: file('m91_alert_still_waiting.caf'),
  },
} as const;
