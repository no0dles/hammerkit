import { generateOGImage } from 'fumadocs-ui/og';
import { appName } from '@/lib/shared';

export const revalidate = false;

// The preview image of the landing page, in the same style as the ones of the docs pages.
// The path ends in .png: a static export writes a route handler as a file of that name.
export function GET() {
  return generateOGImage({
    title: 'Wait less. Build more.',
    description: 'One build definition that runs the same way on your dev machine, in CI and in a coding agent’s sandbox.',
    site: appName,
  });
}
