import type { PageServerLoad } from './$types';
import { getLive } from '#lib/server/live.ts';

export const load: PageServerLoad = () => ({ live: getLive() });
