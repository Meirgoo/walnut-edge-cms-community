import { Hono } from 'hono';
import type { AppHonoEnv } from '../../engine/types';
import { handleMediaUpload } from '../../engine/api/media-upload';

export const uploadRouter = new Hono<AppHonoEnv>();

uploadRouter.post('/', handleMediaUpload);
