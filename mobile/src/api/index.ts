import type { LearningApiClient } from './client';
import { createMockApiClient } from './mockClient';
import { createLiveLearningClient } from './liveLearningClient';

export type { LearningApiClient } from './client';
export type { CommunityApiClient, CommunityApiMethod } from './client';
export { createMockApiClient } from './mockClient';
export type { MockApiClient, MockApiOptions } from './mockClient';
export { createCommunityClient } from './communityClient';
export { createLiveLearningClient } from './liveLearningClient';
export { API_BASE_URL, ApiError } from './http';

/**
 * Which data source backs the app:
 *   - "live" (default): learner data from the backend LMS API; forum,
 *     notifications, checkout and payments via communityClient (also live).
 *   - "mock": seeded fixtures for every learner method. Used by tests (Jest
 *     sets NODE_ENV=test) or by setting EXPO_PUBLIC_DATA_SOURCE=mock.
 */
const useMockData =
  process.env.EXPO_PUBLIC_DATA_SOURCE === 'mock' || process.env.NODE_ENV === 'test';

/**
 * The single active data source for the app. Screens, components and hooks
 * depend only on `LearningApiClient`, never on a transport.
 */
let activeClient: LearningApiClient = useMockData
  ? createMockApiClient()
  : createLiveLearningClient(createMockApiClient());

export function getApiClient(): LearningApiClient {
  return activeClient;
}

/** Escape hatch used by tests and Storybook-style previews. */
export function setApiClient(client: LearningApiClient): void {
  activeClient = client;
}

export function useMockApi(): LearningApiClient {
  return activeClient;
}
