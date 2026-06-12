import type { MessengerPlatformDefinition } from '../types';
import { MessengerLarkBinder } from './binder';

export const lark: MessengerPlatformDefinition = {
  // SystemBot Lark runs as a single platform-wide WS (Lark Long Connection)
  // brought up by dc-center at `messenger:lark:singleton`; all users share it.
  connectionMode: 'websocket',
  createBinder: (creds) => new MessengerLarkBinder(creds),
  id: 'lark',
  name: 'Lark',
};
