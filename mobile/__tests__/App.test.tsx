/**
 * @format
 */

import 'react-native';
import React from 'react';
import App from '../App';

// Note: import explicitly to use the types shipped with jest.
import {expect, it, jest} from '@jest/globals';

// Note: test renderer must be required after react-native.
import renderer, {act} from 'react-test-renderer';

it('renders correctly without leaking real outbound fetch calls', async () => {
  expect(jest.isMockFunction(global.fetch)).toBe(true);
  let tree: ReturnType<typeof renderer.create> | undefined;
  await act(async () => {
    tree = renderer.create(<App />);
    await Promise.resolve();
  });
  await act(async () => {
    tree?.unmount();
  });
});
