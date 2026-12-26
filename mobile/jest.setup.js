jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

jest.mock('react-native-safe-area-context', () =>
  require('react-native-safe-area-context/jest/mock').default,
);

jest.mock('react-native-webview', () => ({ WebView: 'WebView' }));
jest.mock('react-native-svg', () => ({
  __esModule: true,
  default: 'Svg',
  Svg: 'Svg',
  Rect: 'Rect',
  Path: 'Path',
  Line: 'Line',
  Circle: 'Circle',
  Polygon: 'Polygon',
  G: 'G',
  Text: 'SvgText',
}));
jest.mock('react-native-video', () => 'Video');
jest.mock('react-native-gifted-charts', () => ({
  BarChart: 'BarChart',
  LineChart: 'LineChart',
}));

jest.mock('react-native-keychain', () => ({
  getGenericPassword: jest.fn(async () => false),
  setGenericPassword: jest.fn(async () => true),
  resetGenericPassword: jest.fn(async () => true),
}));

jest.mock('react-native-image-picker', () => ({
  launchCamera: jest.fn(async () => ({ didCancel: true })),
  launchImageLibrary: jest.fn(async () => ({ didCancel: true })),
}));

jest.mock('react-native-document-picker', () => ({
  pickSingle: jest.fn(),
  isCancel: jest.fn(() => false),
  types: { doc: 'doc', docx: 'docx' },
}));

jest.mock('react-native-share', () => ({ open: jest.fn() }));

jest.mock('react-native-audio-recorder-player', () =>
  jest.fn().mockImplementation(() => ({
    startRecorder: jest.fn(),
    stopRecorder: jest.fn(),
    startPlayer: jest.fn(),
    stopPlayer: jest.fn(),
    addRecordBackListener: jest.fn(),
    removeRecordBackListener: jest.fn(),
    addPlayBackListener: jest.fn(),
    removePlayBackListener: jest.fn(),
  })),
);

// Prevent unmocked component fetches from leaking real HTTP requests to production
// (https://edu.executor.life) under Node 22+ native global.fetch.
// Returns non-retryable 500 (outside api.ts RETRYABLE_HTTP_STATUSES and != 401)
// so fire-and-forget calls settle immediately without retry timers or auth side effects.
global.fetch = jest.fn(async (url) => {
  const body = JSON.stringify({
    error: 'network_blocked_in_jest',
    url: String(url),
  });
  return {
    ok: false,
    status: 500,
    headers: { get: () => null },
    text: async () => body,
    json: async () => JSON.parse(body),
  };
});
/* eslint-env jest */
