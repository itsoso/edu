#import "EduDeskCameraModule.h"

#import <AVFoundation/AVFoundation.h>
#import <CoreImage/CoreImage.h>
#import <ImageIO/ImageIO.h>
#import <Security/SecRandom.h>
#import <Speech/Speech.h>
#import <UIKit/UIKit.h>
#import <Vision/Vision.h>
#include <arpa/inet.h>
#include <atomic>
#include <cmath>
#include <ifaddrs.h>
#include <net/if.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <sys/socket.h>
#include <unistd.h>
#include <vector>

static NSString *const kDeskCameraEventName = @"EduDeskCameraEvent";

static BOOL eduIsRfc1918IPv4(const struct in_addr *addr) {
  if (!addr) return NO;
  uint32_t ip = ntohl(addr->s_addr);
  uint8_t b0 = (uint8_t)((ip >> 24) & 0xFF);
  uint8_t b1 = (uint8_t)((ip >> 16) & 0xFF);
  if (b0 == 10) return YES;
  if (b0 == 172 && b1 >= 16 && b1 <= 31) return YES;
  if (b0 == 192 && b1 == 168) return YES;
  return NO;
}

static NSString *_Nullable eduDetectLocalWifiIPv4(void) {
  struct ifaddrs *ifaddr = NULL;
  if (getifaddrs(&ifaddr) != 0 || !ifaddr) return nil;
  NSString *preferred = nil;
  NSString *fallback = nil;
  for (struct ifaddrs *ifa = ifaddr; ifa != NULL; ifa = ifa->ifa_next) {
    if (!ifa->ifa_addr || ifa->ifa_addr->sa_family != AF_INET) continue;
    unsigned int flags = ifa->ifa_flags;
    if (!(flags & IFF_UP) || (flags & IFF_LOOPBACK)) continue;
    struct sockaddr_in *sin = (struct sockaddr_in *)ifa->ifa_addr;
    if (!eduIsRfc1918IPv4(&sin->sin_addr)) continue;
    char buf[INET_ADDRSTRLEN] = {0};
    if (!inet_ntop(AF_INET, &sin->sin_addr, buf, sizeof(buf))) continue;
    NSString *ipStr = [NSString stringWithUTF8String:buf];
    NSString *name = ifa->ifa_name ? [NSString stringWithUTF8String:ifa->ifa_name] : @"";
    if ([name isEqualToString:@"en0"]) {
      preferred = ipStr;
      break;
    }
    if (!fallback && ([name hasPrefix:@"en"] || [name hasPrefix:@"bridge"] || [name hasPrefix:@"ap"])) {
      fallback = ipStr;
    }
  }
  freeifaddrs(ifaddr);
  return preferred ?: fallback;
}

static NSString *eduRandomHexToken(void) {
  uint8_t bytes[16];
  if (SecRandomCopyBytes(kSecRandomDefault, sizeof(bytes), bytes) == errSecSuccess) {
    NSMutableString *hex = [NSMutableString stringWithCapacity:32];
    for (size_t i = 0; i < sizeof(bytes); i++) {
      [hex appendFormat:@"%02x", bytes[i]];
    }
    return hex;
  }
  return [[[NSUUID UUID].UUIDString stringByReplacingOccurrencesOfString:@"-" withString:@""]
      lowercaseString];
}

static BOOL eduConstantTimeEqual(NSString *_Nullable a, NSString *_Nullable b) {
  if (!a || !b) return NO;
  NSData *da = [a dataUsingEncoding:NSUTF8StringEncoding];
  NSData *db = [b dataUsingEncoding:NSUTF8StringEncoding];
  if (da.length == 0 || da.length != db.length) return NO;
  const uint8_t *pa = (const uint8_t *)da.bytes;
  const uint8_t *pb = (const uint8_t *)db.bytes;
  uint8_t diff = 0;
  for (NSUInteger i = 0; i < da.length; i++) {
    diff |= (pa[i] ^ pb[i]);
  }
  return diff == 0;
}

static BOOL eduSendAllBytes(int fd, const uint8_t *data, size_t len) {
  size_t sent = 0;
  while (sent < len) {
    ssize_t n = send(fd, data + sent, len - sent, 0);
    if (n <= 0) {
      if (n < 0 && errno == EINTR) continue;
      return NO;
    }
    sent += (size_t)n;
  }
  return YES;
}

@class EduDeskCameraCoordinator;

@interface EduDeskCameraPreviewUIView : UIView
@property (nonatomic, readonly) AVCaptureVideoPreviewLayer *previewLayer;
@property (nonatomic, assign) NSInteger rotationDeg;
@end

@interface EduDeskCameraCoordinator
    : NSObject <AVCaptureVideoDataOutputSampleBufferDelegate,
                AVCapturePhotoCaptureDelegate,
                AVCaptureMetadataOutputObjectsDelegate>

+ (instancetype)shared;

@property (nonatomic, readonly) AVCaptureSession *captureSession;
@property (atomic, copy, nullable) void (^eventSink)(NSDictionary *payload);

- (void)registerPreviewView:(EduDeskCameraPreviewUIView *)view;
- (void)unregisterPreviewView:(EduDeskCameraPreviewUIView *)view;

- (void)startWithScanQr:(BOOL)scanQr
             completion:(void (^)(BOOL ok, NSString *_Nullable errorCode))completion;
- (void)stop;
- (void)setQrScanEnabled:(BOOL)enabled;
- (void)setPaused:(BOOL)paused;
- (void)resetDiffState;
- (void)applyZoom:(CGFloat)zoom
      rotationDeg:(NSInteger)rotationDeg
     exposureBias:(NSNumber *_Nullable)exposureBias;
- (void)captureStillWithDeskew:(BOOL)deskew
                       maxEdge:(CGFloat)maxEdge
                       quality:(CGFloat)quality
                    returnFile:(BOOL)returnFile
                       resolve:(RCTPromiseResolveBlock)resolve
                        reject:(RCTPromiseRejectBlock)reject;
- (void)grabLiveFrameWithMaxEdge:(CGFloat)maxEdge
                         quality:(CGFloat)quality
                         resolve:(RCTPromiseResolveBlock)resolve
                          reject:(RCTPromiseRejectBlock)reject;
- (void)startLanPreviewServerWithMaxEdge:(CGFloat)maxEdge
                                 quality:(CGFloat)quality
                                     fps:(CGFloat)fps
                                 resolve:(RCTPromiseResolveBlock)resolve
                                  reject:(RCTPromiseRejectBlock)reject;
- (void)stopLanPreviewServer;
- (NSDictionary *)lanPreviewStats;
- (void)getLatestLanFrameBase64SinceSeq:(double)sinceSeq
                                maxEdge:(CGFloat)maxEdge
                                quality:(CGFloat)quality
                                resolve:(RCTPromiseResolveBlock)resolve
                                 reject:(RCTPromiseRejectBlock)reject;
- (void)cleanupTempFileUri:(NSString *)uri;
@end

@implementation EduDeskCameraPreviewUIView {
  AVCaptureVideoPreviewLayer *_previewLayer;
}

- (AVCaptureVideoPreviewLayer *)previewLayer {
  return _previewLayer;
}

- (instancetype)initWithFrame:(CGRect)frame {
  self = [super initWithFrame:frame];
  if (self) {
    self.backgroundColor = [UIColor blackColor];
    self.clipsToBounds = YES;
    _previewLayer = [AVCaptureVideoPreviewLayer layer];
    _previewLayer.videoGravity = AVLayerVideoGravityResizeAspectFill;
    [self.layer addSublayer:_previewLayer];
  }
  return self;
}

- (void)layoutSubviews {
  [super layoutSubviews];
  [self updatePreviewLayerLayout];
}

- (void)traitCollectionDidChange:(UITraitCollection *)previousTraitCollection {
  [super traitCollectionDidChange:previousTraitCollection];
  [self updatePreviewLayerLayout];
}

- (void)setRotationDeg:(NSInteger)rotationDeg {
  NSInteger norm = ((rotationDeg % 360) + 360) % 360;
  _rotationDeg = norm;
  [self updatePreviewLayerLayout];
}

- (void)updatePreviewLayerLayout {
  CGRect b = self.bounds;
  if (CGRectIsEmpty(b)) return;
  [CATransaction begin];
  [CATransaction setDisableActions:YES];
  BOOL swapped = (_rotationDeg == 90 || _rotationDeg == 270);
  _previewLayer.bounds = swapped ? CGRectMake(0, 0, b.size.height, b.size.width)
                                 : CGRectMake(0, 0, b.size.width, b.size.height);
  _previewLayer.position = CGPointMake(CGRectGetMidX(b), CGRectGetMidY(b));
  CGFloat rad = (CGFloat)_rotationDeg * M_PI / 180.0;
  _previewLayer.affineTransform = CGAffineTransformMakeRotation(rad);
  [CATransaction commit];
}

- (void)didMoveToWindow {
  [super didMoveToWindow];
  if (self.window) {
    [[EduDeskCameraCoordinator shared] registerPreviewView:self];
  } else {
    [[EduDeskCameraCoordinator shared] unregisterPreviewView:self];
  }
}

@end

#pragma mark - Shared Capture Coordinator (3-Queue Decoupled Architecture)

@implementation EduDeskCameraCoordinator {
  // 1. _sessionQueue: fast camera control plane ONLY (start/stop/zoom/capture trigger)
  // 2. _visionQueue: 1fps Neural Engine hand pose + zero-alloc C++ frame-diff
  // 3. _processingQueue: heavy Vision deskew + CoreImage pencil enhance + JPEG/file I/O
  dispatch_queue_t _sessionQueue;
  dispatch_queue_t _visionQueue;
  dispatch_queue_t _processingQueue;
  AVCaptureSession *_captureSession;
  AVCaptureDevice *_videoDevice;
  AVCapturePhotoOutput *_photoOutput;
  AVCaptureVideoDataOutput *_videoOutput;
  AVCaptureMetadataOutput *_metadataOutput;
  CIContext *_photoCiContext;
  CIContext *_visionCiContext;
  CGColorSpaceRef _rgbColorSpace;
  // 复用 Apple Vision 请求对象：_handPoseRequest 专属 _visionQueue，_docSegRequest 专属 _processingQueue
  VNDetectHumanHandPoseRequest *_handPoseRequest;
  VNDetectDocumentSegmentationRequest *_docSegRequest;
  NSHashTable<EduDeskCameraPreviewUIView *> *_previewViews;

  BOOL _configured;
  BOOL _notificationsRegistered;
  std::atomic<bool> _atomicQrScan;
  std::atomic<bool> _atomicPaused;
  std::atomic<double> _atomicVisionIntervalSec;
  std::atomic<bool> _visionBusy;
  std::atomic<NSInteger> _atomicRotationDeg;
  NSInteger _rotationDeg;
  CGFloat _requestedZoom;
  float _requestedExposureBias;

  // _visionQueue-exclusive zero-shutter live frame promise state
  RCTPromiseResolveBlock _pendingLiveResolve;
  RCTPromiseRejectBlock _pendingLiveReject;
  NSUUID *_pendingLiveToken;
  CGFloat _pendingLiveMaxEdge;
  CGFloat _pendingLiveQuality;

  // _visionQueue-exclusive state (zero ObjC NSNumber allocations per tick)
  NSTimeInterval _lastSampleTs;
  NSTimeInterval _lastQrEmitTs;
  std::vector<float> _prevGridLuma;
  std::vector<float> _prevSettledBlocks;
  NSMutableDictionary<NSNumber *, NSNumber *> *_darkenedBlockTs;
  NSMutableDictionary<NSNumber *, NSMutableArray<NSNumber *> *> *_eraseHistory;
  NSInteger _stableSeconds;
  BOOL _pendingDraftSync;
  BOOL _sessionHandOccluded;

  // _sessionQueue-exclusive capture promise state
  RCTPromiseResolveBlock _pendingResolve;
  RCTPromiseRejectBlock _pendingReject;
  NSUUID *_pendingPhotoToken;
  BOOL _pendingDeskew;
  BOOL _pendingReturnFile;
  CGFloat _pendingMaxEdge;
  CGFloat _pendingQuality;
  NSInteger _pendingRetryCount;

  // Built-in LAN HTTP/MJPEG direct preview server + shared zero-double-encode buffer for WebRTC DataChannel
  dispatch_queue_t _lanAcceptQueue;
  dispatch_queue_t _lanEncodeQueue;
  CIContext *_lanCiContext;
  NSCondition *_lanFrameCond;
  NSData *_lanLatestJpeg;
  NSInteger _lanLatestWidth;
  NSInteger _lanLatestHeight;
  NSString *_lanServerToken;
  NSString *_lanLocalIp;
  int _lanListenFd;
  uint16_t _lanPort;
  std::atomic<bool> _lanServerActive;
  std::atomic<bool> _lanEncodeBusy;
  std::atomic<uint64_t> _lanLatestSeq;
  std::atomic<double> _lanLastEncodeTs;
  std::atomic<double> _lanLastViewerTs;
  std::atomic<double> _lanRtcFeedLastTs;
  std::atomic<int> _lanActiveStreams;
  std::atomic<uint64_t> _lanFramesServed;
  std::atomic<double> _lanTargetMaxEdge;
  std::atomic<double> _lanTargetQuality;
  std::atomic<double> _lanMinIntervalSec;
}

+ (instancetype)shared {
  static EduDeskCameraCoordinator *inst = nil;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    inst = [[EduDeskCameraCoordinator alloc] init];
  });
  return inst;
}

- (instancetype)init {
  self = [super init];
  if (self) {
    dispatch_queue_attr_t ctrlAttr =
        dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INTERACTIVE, 0);
    dispatch_queue_attr_t visAttr =
        dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_UTILITY, 0);
    dispatch_queue_attr_t procAttr =
        dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INITIATED, 0);
    _sessionQueue = dispatch_queue_create("life.executor.edu.desk.camera.ctrl", ctrlAttr);
    _visionQueue = dispatch_queue_create("life.executor.edu.desk.camera.vision", visAttr);
    _processingQueue = dispatch_queue_create("life.executor.edu.desk.camera.proc", procAttr);
    _captureSession = [[AVCaptureSession alloc] init];
    _photoOutput = [[AVCapturePhotoOutput alloc] init];
    _videoOutput = [[AVCaptureVideoDataOutput alloc] init];
    _metadataOutput = [[AVCaptureMetadataOutput alloc] init];
    NSDictionary *ciOpts = @{kCIContextCacheIntermediates : @NO};
    _photoCiContext = [CIContext contextWithOptions:ciOpts];
    _visionCiContext = [CIContext contextWithOptions:ciOpts];
    _rgbColorSpace = CGColorSpaceCreateDeviceRGB();
    _handPoseRequest = [[VNDetectHumanHandPoseRequest alloc] init];
    _handPoseRequest.maximumHandCount = 2;
    _docSegRequest = [[VNDetectDocumentSegmentationRequest alloc] init];
    _previewViews = [NSHashTable weakObjectsHashTable];
    _darkenedBlockTs = [NSMutableDictionary dictionary];
    _eraseHistory = [NSMutableDictionary dictionary];
    _requestedZoom = 1.0;
    _requestedExposureBias = -0.25f;
    _rotationDeg = 0;
    _atomicRotationDeg.store(0);
    _atomicQrScan.store(false);
    _atomicPaused.store(false);
    _atomicVisionIntervalSec.store(1.0);
    _visionBusy.store(false);

    dispatch_queue_attr_t lanAttr =
        dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INITIATED, 0);
    _lanAcceptQueue = dispatch_queue_create("life.executor.edu.desk.lan.accept", lanAttr);
    _lanEncodeQueue = dispatch_queue_create("life.executor.edu.desk.lan.encode", lanAttr);
    _lanCiContext = [CIContext contextWithOptions:ciOpts];
    _lanFrameCond = [[NSCondition alloc] init];
    _lanListenFd = -1;
    _lanPort = 0;
    _lanLatestWidth = 0;
    _lanLatestHeight = 0;
    _lanServerActive.store(false);
    _lanEncodeBusy.store(false);
    _lanLatestSeq.store(0);
    _lanLastEncodeTs.store(0.0);
    _lanLastViewerTs.store(0.0);
    _lanRtcFeedLastTs.store(0.0);
    _lanActiveStreams.store(0);
    _lanFramesServed.store(0);
    _lanTargetMaxEdge.store(720.0);
    _lanTargetQuality.store(0.62);
    _lanMinIntervalSec.store(0.065);
  }
  return self;
}

- (void)dealloc {
  if (_rgbColorSpace) {
    CGColorSpaceRelease(_rgbColorSpace);
    _rgbColorSpace = NULL;
  }
}

- (void)sweepTempFramesOnProcessingQueueRemoveAll:(BOOL)removeAll {
  NSFileManager *fm = [NSFileManager defaultManager];
  NSString *tmpDir = NSTemporaryDirectory();
  NSArray<NSString *> *items = [fm contentsOfDirectoryAtPath:tmpDir error:nil];
  NSDate *now = [NSDate date];
  for (NSString *name in items) {
    BOOL isJpg = ([name hasPrefix:@"edu_desk_"] && [name hasSuffix:@".jpg"]);
    BOOL isPdf = ([name hasPrefix:@"edu_desk_ws_"] && [name hasSuffix:@".pdf"]);
    if (!isJpg && !isPdf) continue;
    NSString *full = [tmpDir stringByAppendingPathComponent:name];
    if (isJpg && removeAll) {
      [fm removeItemAtPath:full error:nil];
      continue;
    }
    NSDictionary *attrs = [fm attributesOfItemAtPath:full error:nil];
    NSDate *mod = attrs[NSFileModificationDate];
    NSTimeInterval ttl = isPdf ? 1800.0 : 120.0;
    if (!mod || [now timeIntervalSinceDate:mod] > ttl) {
      [fm removeItemAtPath:full error:nil];
    }
  }
}

- (void)cleanupTempFileUri:(NSString *)uri {
  if (!uri.length) return;
  dispatch_async(_processingQueue, ^{
    NSURL *url = [NSURL URLWithString:uri];
    NSString *path = url.isFileURL ? url.path : uri;
    if (!path.length) return;
    NSString *stdPath = [[path stringByStandardizingPath] stringByResolvingSymlinksInPath];
    NSString *stdTmp =
        [[NSTemporaryDirectory() stringByStandardizingPath] stringByResolvingSymlinksInPath];
    NSString *parentDir = stdPath.stringByDeletingLastPathComponent;
    NSString *fileName = stdPath.lastPathComponent;
    BOOL allowedJpg = ([fileName hasPrefix:@"edu_desk_"] && [fileName hasSuffix:@".jpg"]);
    BOOL allowedPdf = ([fileName hasPrefix:@"edu_desk_ws_"] && [fileName hasSuffix:@".pdf"]);
    if ([parentDir isEqualToString:stdTmp] && (allowedJpg || allowedPdf)) {
      [[NSFileManager defaultManager] removeItemAtPath:stdPath error:nil];
    }
  });
}

- (AVCaptureSession *)captureSession {
  return _captureSession;
}

- (void)registerPreviewView:(EduDeskCameraPreviewUIView *)view {
  __weak EduDeskCameraPreviewUIView *weakView = view;
  dispatch_async(_sessionQueue, ^{
    NSInteger rot = self->_rotationDeg;
    dispatch_async(dispatch_get_main_queue(), ^{
      EduDeskCameraPreviewUIView *strongView = weakView;
      if (!strongView) return;
      strongView.previewLayer.session = self->_captureSession;
      strongView.rotationDeg = rot;
      [self->_previewViews addObject:strongView];
    });
  });
}

- (void)unregisterPreviewView:(EduDeskCameraPreviewUIView *)view {
  dispatch_async(dispatch_get_main_queue(), ^{
    [self->_previewViews removeObject:view];
    if (view.previewLayer.session == self->_captureSession) {
      view.previewLayer.session = nil;
    }
  });
}

- (void)emitEvent:(NSDictionary *)payload {
  void (^sink)(NSDictionary *) = self.eventSink;
  if (sink) {
    sink(payload);
  }
}

- (void)resetDiffStateOnVisionQueue {
  _prevGridLuma.clear();
  _prevSettledBlocks.clear();
  [_darkenedBlockTs removeAllObjects];
  [_eraseHistory removeAllObjects];
  _stableSeconds = 0;
  _pendingDraftSync = NO;
  _sessionHandOccluded = NO;
}

- (void)scheduleResetDiffState {
  dispatch_async(_visionQueue, ^{
    [self resetDiffStateOnVisionQueue];
  });
}

- (void)cancelPendingPhotoOnQueueWithCode:(NSString *)code message:(NSString *)msg {
  if (_pendingReject) {
    RCTPromiseRejectBlock reject = _pendingReject;
    _pendingResolve = nil;
    _pendingReject = nil;
    _pendingPhotoToken = nil;
    _pendingRetryCount = 0;
    reject(code, msg, nil);
  }
}

- (void)refocusCenterOnQueue {
  if (!_videoDevice) return;
  NSError *err = nil;
  if ([_videoDevice lockForConfiguration:&err]) {
    if (_videoDevice.isFocusPointOfInterestSupported) {
      _videoDevice.focusPointOfInterest = CGPointMake(0.5, 0.5);
    }
    if ([_videoDevice isFocusModeSupported:AVCaptureFocusModeContinuousAutoFocus]) {
      _videoDevice.focusMode = AVCaptureFocusModeContinuousAutoFocus;
    }
    if (_videoDevice.isExposurePointOfInterestSupported) {
      _videoDevice.exposurePointOfInterest = CGPointMake(0.5, 0.5);
    }
    if ([_videoDevice isExposureModeSupported:AVCaptureExposureModeContinuousAutoExposure]) {
      _videoDevice.exposureMode = AVCaptureExposureModeContinuousAutoExposure;
    }
    // 大路灯强照明下纸面高光易冲淡 2B 铅笔细字，默认 -0.25 EV，支持观测台三档远程曝光调节
    float minBias = _videoDevice.minExposureTargetBias;
    float maxBias = _videoDevice.maxExposureTargetBias;
    if (minBias < maxBias) {
      float targetBias = fmaxf(minBias, fminf(maxBias, _requestedExposureBias));
      [_videoDevice setExposureTargetBias:targetBias completionHandler:nil];
    }
    [_videoDevice unlockForConfiguration];
  }
}

- (void)updateThermalPolicyOnQueueEmit:(BOOL)shouldEmit {
  NSProcessInfoThermalState state = [NSProcessInfo processInfo].thermalState;
  NSString *level = @"nominal";
  NSTimeInterval nextInterval = 1.0;
  switch (state) {
    case NSProcessInfoThermalStateNominal:
      level = @"nominal";
      nextInterval = 1.0;
      break;
    case NSProcessInfoThermalStateFair:
      level = @"fair";
      nextInterval = 1.0;
      break;
    case NSProcessInfoThermalStateSerious:
      level = @"serious";
      nextInterval = 2.5;
      break;
    case NSProcessInfoThermalStateCritical:
      level = @"critical";
      nextInterval = 5.0;
      break;
  }
  _atomicVisionIntervalSec.store(nextInterval);
  if (shouldEmit) {
    [self emitEvent:@{@"type" : @"thermal_state", @"level" : level}];
  }
}

- (void)handleThermalStateChanged:(NSNotification *)note {
  dispatch_async(_sessionQueue, ^{
    [self updateThermalPolicyOnQueueEmit:YES];
  });
}

- (void)applyThermalThrottleOnQueue:(AVCaptureDevice *)device {
  if (!device) return;
  BOOL supports10fps = NO;
  for (AVFrameRateRange *range in device.activeFormat.videoSupportedFrameRateRanges) {
    if (range.minFrameRate <= 10.0 && range.maxFrameRate >= 10.0) {
      supports10fps = YES;
      break;
    }
  }
  if (!supports10fps) return;
  NSError *lockErr = nil;
  if ([device lockForConfiguration:&lockErr]) {
    device.activeVideoMinFrameDuration = CMTimeMake(1, 10);
    [device unlockForConfiguration];
  }
}

- (void)applyZoomOnQueue:(CGFloat)zoom {
  _requestedZoom = MAX(1.0, MIN(3.0, zoom));
  if (!_videoDevice) return;
  CGFloat maxZ = MIN(4.0, _videoDevice.activeFormat.videoMaxZoomFactor);
  CGFloat minZ = 1.0;
  if (@available(iOS 11.0, *)) {
    minZ = MAX(1.0, _videoDevice.minAvailableVideoZoomFactor);
  }
  CGFloat clamped = MAX(minZ, MIN(maxZ, _requestedZoom));
  NSError *err = nil;
  if ([_videoDevice lockForConfiguration:&err]) {
    _videoDevice.videoZoomFactor = clamped;
    [_videoDevice unlockForConfiguration];
  }
}

- (void)configureSessionIfNeededOnQueue:(void (^)(BOOL ok, NSString *_Nullable err))completion {
  if (_configured) {
    completion(YES, nil);
    return;
  }

  AVCaptureDevice *device =
      [AVCaptureDevice defaultDeviceWithDeviceType:AVCaptureDeviceTypeBuiltInWideAngleCamera
                                         mediaType:AVMediaTypeVideo
                                          position:AVCaptureDevicePositionBack];
  if (!device) {
    device = [AVCaptureDevice defaultDeviceWithMediaType:AVMediaTypeVideo];
  }
  if (!device) {
    completion(NO, @"camera_unavailable");
    return;
  }

  NSError *inputErr = nil;
  AVCaptureDeviceInput *input = [AVCaptureDeviceInput deviceInputWithDevice:device error:&inputErr];
  if (!input || inputErr) {
    completion(NO, @"camera_input_failed");
    return;
  }

  [_captureSession beginConfiguration];
  if ([_captureSession canSetSessionPreset:AVCaptureSessionPresetPhoto]) {
    _captureSession.sessionPreset = AVCaptureSessionPresetPhoto;
  }
  if ([_captureSession canAddInput:input]) {
    [_captureSession addInput:input];
    _videoDevice = device;
  } else {
    [_captureSession commitConfiguration];
    completion(NO, @"camera_add_input_failed");
    return;
  }

  if ([_captureSession canAddOutput:_photoOutput]) {
    [_captureSession addOutput:_photoOutput];
    if (@available(iOS 13.0, *)) {
      _photoOutput.maxPhotoQualityPrioritization = AVCapturePhotoQualityPrioritizationBalanced;
    }
    if (@available(iOS 17.0, *)) {
      if (_photoOutput.isAutoDeferredPhotoDeliverySupported) {
        _photoOutput.autoDeferredPhotoDeliveryEnabled = NO;
      }
    }
    AVCaptureConnection *photoConn = [_photoOutput connectionWithMediaType:AVMediaTypeVideo];
    if (photoConn && photoConn.isVideoOrientationSupported) {
      photoConn.videoOrientation = AVCaptureVideoOrientationPortrait;
    }
  }

  _videoOutput.alwaysDiscardsLateVideoFrames = YES;
  _videoOutput.videoSettings = @{
    (NSString *)kCVPixelBufferPixelFormatTypeKey : @(kCVPixelFormatType_32BGRA)
  };
  [_videoOutput setSampleBufferDelegate:self queue:_visionQueue];
  if ([_captureSession canAddOutput:_videoOutput]) {
    [_captureSession addOutput:_videoOutput];
  }

  if ([_captureSession canAddOutput:_metadataOutput]) {
    [_captureSession addOutput:_metadataOutput];
    [_metadataOutput setMetadataObjectsDelegate:self queue:_sessionQueue];
    if ([_metadataOutput.availableMetadataObjectTypes containsObject:AVMetadataObjectTypeQRCode]) {
      _metadataOutput.metadataObjectTypes =
          _atomicQrScan.load() ? @[ AVMetadataObjectTypeQRCode ] : @[];
    }
  }

  [_captureSession commitConfiguration];
  [self applyThermalThrottleOnQueue:_videoDevice];
  [self applyZoomOnQueue:_requestedZoom];
  [self refocusCenterOnQueue];
  [self updateThermalPolicyOnQueueEmit:NO];
  _configured = YES;

  if (!_notificationsRegistered) {
    _notificationsRegistered = YES;
    [[NSNotificationCenter defaultCenter] addObserver:self
                                             selector:@selector(handleSessionInterrupted:)
                                                 name:AVCaptureSessionWasInterruptedNotification
                                               object:_captureSession];
    [[NSNotificationCenter defaultCenter] addObserver:self
                                             selector:@selector(handleSessionInterruptionEnded:)
                                                 name:AVCaptureSessionInterruptionEndedNotification
                                               object:_captureSession];
    [[NSNotificationCenter defaultCenter] addObserver:self
                                             selector:@selector(handleThermalStateChanged:)
                                                 name:NSProcessInfoThermalStateDidChangeNotification
                                               object:nil];
  }

  completion(YES, nil);
}

- (void)startWithScanQr:(BOOL)scanQr
             completion:(void (^)(BOOL ok, NSString *_Nullable errorCode))completion {
  AVAuthorizationStatus status = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo];
  if (status == AVAuthorizationStatusDenied || status == AVAuthorizationStatusRestricted) {
    completion(NO, @"camera_permission_denied");
    return;
  }

  void (^launchBlock)(void) = ^{
    dispatch_async(self->_processingQueue, ^{
      [self sweepTempFramesOnProcessingQueueRemoveAll:NO];
    });
    dispatch_async(self->_sessionQueue, ^{
      self->_atomicQrScan.store(scanQr);
      self->_atomicPaused.store(false);
      [self scheduleResetDiffState];
      [self configureSessionIfNeededOnQueue:^(BOOL ok, NSString *_Nullable err) {
        if (!ok) {
          completion(NO, err);
          return;
        }
        if ([self->_metadataOutput.availableMetadataObjectTypes
                containsObject:AVMetadataObjectTypeQRCode]) {
          self->_metadataOutput.metadataObjectTypes =
              self->_atomicQrScan.load() ? @[ AVMetadataObjectTypeQRCode ] : @[];
        }
        if (!self->_captureSession.isRunning) {
          [self->_captureSession startRunning];
        }
        completion(YES, nil);
      }];
    });
  };

  if (status == AVAuthorizationStatusNotDetermined) {
    [AVCaptureDevice requestAccessForMediaType:AVMediaTypeVideo
                             completionHandler:^(BOOL granted) {
                               if (granted) {
                                 launchBlock();
                               } else {
                                 completion(NO, @"camera_permission_denied");
                               }
                             }];
  } else {
    launchBlock();
  }
}

- (void)cancelPendingLiveFrameOnVisionQueueWithCode:(NSString *)code message:(NSString *)msg {
  if (_pendingLiveReject) {
    RCTPromiseRejectBlock reject = _pendingLiveReject;
    _pendingLiveResolve = nil;
    _pendingLiveReject = nil;
    _pendingLiveToken = nil;
    reject(code, msg, nil);
  }
}

- (void)grabLiveFrameWithMaxEdge:(CGFloat)maxEdge
                         quality:(CGFloat)quality
                         resolve:(RCTPromiseResolveBlock)resolve
                          reject:(RCTPromiseRejectBlock)reject {
  CGFloat clampedEdge = MAX(240.0, MIN(1280.0, maxEdge));
  CGFloat clampedQuality = MAX(0.35, MIN(0.9, quality));
  dispatch_async(_visionQueue, ^{
    if (self->_atomicPaused.load()) {
      reject(@"camera_paused", @"Camera is paused", nil);
      return;
    }
    if (self->_pendingLiveReject) {
      reject(@"live_busy", @"Live frame grab already in progress", nil);
      return;
    }
    NSUUID *token = [NSUUID UUID];
    self->_pendingLiveResolve = [resolve copy];
    self->_pendingLiveReject = [reject copy];
    self->_pendingLiveToken = token;
    self->_pendingLiveMaxEdge = clampedEdge;
    self->_pendingLiveQuality = clampedQuality;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.5 * NSEC_PER_SEC)),
                   self->_visionQueue, ^{
                     if ([self->_pendingLiveToken isEqual:token]) {
                       [self cancelPendingLiveFrameOnVisionQueueWithCode:@"live_timeout"
                                                                 message:@"No video frame received"];
                     }
                   });
  });
}

- (void)stop {
  _atomicQrScan.store(false);
  _atomicPaused.store(true);
  [self stopLanPreviewServer];
  [self scheduleResetDiffState];
  dispatch_async(_visionQueue, ^{
    [self cancelPendingLiveFrameOnVisionQueueWithCode:@"camera_stopped" message:@"Camera stopped"];
  });
  dispatch_async(_processingQueue, ^{
    [self sweepTempFramesOnProcessingQueueRemoveAll:YES];
  });
  dispatch_async(_sessionQueue, ^{
    [self cancelPendingPhotoOnQueueWithCode:@"camera_stopped" message:@"Camera stopped"];
    if (self->_captureSession.isRunning) {
      [self->_captureSession stopRunning];
    }
  });
}

- (void)setQrScanEnabled:(BOOL)enabled {
  _atomicQrScan.store(enabled);
  dispatch_async(_sessionQueue, ^{
    if (self->_configured &&
        [self->_metadataOutput.availableMetadataObjectTypes
            containsObject:AVMetadataObjectTypeQRCode]) {
      self->_metadataOutput.metadataObjectTypes =
          enabled ? @[ AVMetadataObjectTypeQRCode ] : @[];
    }
  });
}

- (void)setPaused:(BOOL)paused {
  _atomicPaused.store(paused);
  if (paused) {
    [self stopLanPreviewServer];
    [self scheduleResetDiffState];
  }
}

#pragma mark - Built-in LAN HTTP/MJPEG Direct Stream Server & WebRTC Frame Feed

- (void)handleLanClientSocket:(int)clientFd expectedToken:(NSString *)expectedToken {
  int yes = 1;
  setsockopt(clientFd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes));
  setsockopt(clientFd, IPPROTO_TCP, TCP_NODELAY, &yes, sizeof(yes));
  struct timeval tv;
  tv.tv_sec = 2;
  tv.tv_usec = 0;
  setsockopt(clientFd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
  setsockopt(clientFd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));

  char reqBuf[4096];
  size_t totalRead = 0;
  while (totalRead < sizeof(reqBuf) - 1) {
    ssize_t n = recv(clientFd, reqBuf + totalRead, sizeof(reqBuf) - 1 - totalRead, 0);
    if (n <= 0) break;
    totalRead += (size_t)n;
    reqBuf[totalRead] = '\0';
    if (strstr(reqBuf, "\r\n\r\n") != NULL) break;
  }
  if (totalRead == 0) {
    close(clientFd);
    return;
  }

  NSString *reqStr = [[NSString alloc] initWithBytes:reqBuf
                                              length:totalRead
                                            encoding:NSASCIIStringEncoding];
  NSString *firstLine = [[reqStr componentsSeparatedByString:@"\r\n"] firstObject] ?: @"";
  NSArray<NSString *> *parts = [firstLine componentsSeparatedByString:@" "];
  if (parts.count < 2) {
    close(clientFd);
    return;
  }
  NSString *method = parts[0];
  NSString *rawTarget = parts[1];

  if ([method isEqualToString:@"OPTIONS"]) {
    const char *resp = "HTTP/1.1 204 No Content\r\n"
                       "Access-Control-Allow-Origin: *\r\n"
                       "Access-Control-Allow-Methods: GET, OPTIONS\r\n"
                       "Connection: close\r\n\r\n";
    eduSendAllBytes(clientFd, (const uint8_t *)resp, strlen(resp));
    close(clientFd);
    return;
  }
  if (![method isEqualToString:@"GET"]) {
    const char *resp = "HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n";
    eduSendAllBytes(clientFd, (const uint8_t *)resp, strlen(resp));
    close(clientFd);
    return;
  }

  NSURLComponents *comps = [NSURLComponents componentsWithString:[@"http://local" stringByAppendingString:rawTarget]];
  NSString *path = comps.path ?: @"/";
  NSString *token = nil;
  for (NSURLQueryItem *qi in comps.queryItems) {
    if ([qi.name isEqualToString:@"token"]) {
      token = qi.value;
      break;
    }
  }
  if (!eduConstantTimeEqual(token, expectedToken)) {
    const char *resp = "HTTP/1.1 403 Forbidden\r\n"
                       "Access-Control-Allow-Origin: *\r\n"
                       "Connection: close\r\n\r\nforbidden";
    eduSendAllBytes(clientFd, (const uint8_t *)resp, strlen(resp));
    close(clientFd);
    return;
  }

  _lanLastViewerTs.store([[NSDate date] timeIntervalSince1970]);

  if ([path isEqualToString:@"/frame.jpg"]) {
    NSData *jpg = nil;
    [_lanFrameCond lock];
    if (!_lanLatestJpeg && _lanServerActive.load() && !_atomicPaused.load()) {
      [_lanFrameCond waitUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.65]];
    }
    jpg = _lanLatestJpeg;
    [_lanFrameCond unlock];

    if (!jpg.length || !_lanServerActive.load() || _atomicPaused.load()) {
      const char *resp = "HTTP/1.1 503 Service Unavailable\r\n"
                         "Cache-Control: no-store\r\n"
                         "Access-Control-Allow-Origin: *\r\n"
                         "Connection: close\r\n\r\n";
      eduSendAllBytes(clientFd, (const uint8_t *)resp, strlen(resp));
      close(clientFd);
      return;
    }
    NSString *hdr = [NSString
        stringWithFormat:@"HTTP/1.1 200 OK\r\n"
                         @"Content-Type: image/jpeg\r\n"
                         @"Content-Length: %lu\r\n"
                         @"Cache-Control: no-store, max-age=0\r\n"
                         @"Access-Control-Allow-Origin: *\r\n"
                         @"Connection: close\r\n\r\n",
                         (unsigned long)jpg.length];
    NSData *hdrData = [hdr dataUsingEncoding:NSASCIIStringEncoding];
    if (eduSendAllBytes(clientFd, (const uint8_t *)hdrData.bytes, hdrData.length)) {
      if (eduSendAllBytes(clientFd, (const uint8_t *)jpg.bytes, jpg.length)) {
        _lanFramesServed.fetch_add(1);
      }
    }
    close(clientFd);
    return;
  }

  if ([path isEqualToString:@"/stream.mjpeg"] || [path isEqualToString:@"/stream.mjpg"]) {
    if (_lanActiveStreams.fetch_add(1) >= 4) {
      _lanActiveStreams.fetch_sub(1);
      const char *resp = "HTTP/1.1 503 Service Unavailable\r\n"
                         "Access-Control-Allow-Origin: *\r\n"
                         "Connection: close\r\n\r\ntoo many viewers";
      eduSendAllBytes(clientFd, (const uint8_t *)resp, strlen(resp));
      close(clientFd);
      return;
    }

    const char *streamHdr =
        "HTTP/1.1 200 OK\r\n"
        "Content-Type: multipart/x-mixed-replace; boundary=eduframe\r\n"
        "Cache-Control: no-store, no-cache, must-revalidate, max-age=0\r\n"
        "Pragma: no-cache\r\n"
        "Access-Control-Allow-Origin: *\r\n"
        "Connection: close\r\n\r\n";
    BOOL ok = eduSendAllBytes(clientFd, (const uint8_t *)streamHdr, strlen(streamHdr));
    uint64_t lastSeq = 0;

    while (ok && _lanServerActive.load() && !_atomicPaused.load()) {
      _lanLastViewerTs.store([[NSDate date] timeIntervalSince1970]);
      NSData *jpg = nil;
      uint64_t curSeq = 0;
      [_lanFrameCond lock];
      if (_lanLatestSeq.load() == lastSeq && _lanServerActive.load() && !_atomicPaused.load()) {
        [_lanFrameCond waitUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.5]];
      }
      curSeq = _lanLatestSeq.load();
      if (curSeq != lastSeq) {
        jpg = _lanLatestJpeg;
      }
      [_lanFrameCond unlock];

      if (!_lanServerActive.load() || _atomicPaused.load()) break;
      if (!jpg.length || curSeq == lastSeq) continue;

      char partHdr[160];
      int hdrLen = snprintf(partHdr, sizeof(partHdr),
                            "--eduframe\r\n"
                            "Content-Type: image/jpeg\r\n"
                            "Content-Length: %lu\r\n\r\n",
                            (unsigned long)jpg.length);
      if (hdrLen <= 0) break;
      if (!eduSendAllBytes(clientFd, (const uint8_t *)partHdr, (size_t)hdrLen) ||
          !eduSendAllBytes(clientFd, (const uint8_t *)jpg.bytes, jpg.length) ||
          !eduSendAllBytes(clientFd, (const uint8_t *)"\r\n", 2)) {
        ok = NO;
        break;
      }
      lastSeq = curSeq;
      _lanFramesServed.fetch_add(1);
    }

    _lanActiveStreams.fetch_sub(1);
    close(clientFd);
    return;
  }

  const char *resp = "HTTP/1.1 404 Not Found\r\n"
                     "Access-Control-Allow-Origin: *\r\n"
                     "Connection: close\r\n\r\nnot found";
  eduSendAllBytes(clientFd, (const uint8_t *)resp, strlen(resp));
  close(clientFd);
}

- (void)startLanPreviewServerWithMaxEdge:(CGFloat)maxEdge
                                 quality:(CGFloat)quality
                                     fps:(CGFloat)fps
                                 resolve:(RCTPromiseResolveBlock)resolve
                                  reject:(RCTPromiseRejectBlock)reject {
  CGFloat clampedEdge = MAX(320.0, MIN(1280.0, maxEdge > 0 ? maxEdge : 720.0));
  CGFloat clampedQ = MAX(0.38, MIN(0.88, quality > 0 ? quality : 0.62));
  CGFloat clampedFps = MAX(4.0, MIN(24.0, fps > 0 ? fps : 15.0));
  _lanTargetMaxEdge.store(clampedEdge);
  _lanTargetQuality.store(clampedQ);
  _lanMinIntervalSec.store(1.0 / clampedFps);

  NSString *ip = eduDetectLocalWifiIPv4();
  if (!ip.length) {
    [self stopLanPreviewServer];
    resolve(@{@"running" : @NO, @"reason" : @"no_lan_ip"});
    return;
  }

  [_lanFrameCond lock];
  BOOL alreadyRunning = (_lanServerActive.load() && _lanListenFd >= 0 && _lanPort > 0 &&
                         [_lanLocalIp isEqualToString:ip] && _lanServerToken.length > 0);
  if (alreadyRunning) {
    NSString *frameUrl = [NSString
        stringWithFormat:@"http://%@:%u/frame.jpg?token=%@", _lanLocalIp, _lanPort, _lanServerToken];
    NSString *mjpegUrl = [NSString
        stringWithFormat:@"http://%@:%u/stream.mjpeg?token=%@", _lanLocalIp, _lanPort, _lanServerToken];
    uint16_t port = _lanPort;
    NSString *curIp = _lanLocalIp;
    [_lanFrameCond unlock];
    _lanLastViewerTs.store([[NSDate date] timeIntervalSince1970]);
    resolve(@{
      @"running" : @YES,
      @"ip" : curIp,
      @"port" : @(port),
      @"frameUrl" : frameUrl,
      @"mjpegUrl" : mjpegUrl,
    });
    return;
  }
  [_lanFrameCond unlock];

  [self stopLanPreviewServer];

  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) {
    resolve(@{@"running" : @NO, @"reason" : @"socket_failed"});
    return;
  }
  int yes = 1;
  setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));
  setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes));

  struct sockaddr_in addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin_family = AF_INET;
  addr.sin_addr.s_addr = htonl(INADDR_ANY);
  addr.sin_port = htons(0);
  if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0 || listen(fd, 8) != 0) {
    close(fd);
    resolve(@{@"running" : @NO, @"reason" : @"bind_failed"});
    return;
  }

  socklen_t addrLen = sizeof(addr);
  if (getsockname(fd, (struct sockaddr *)&addr, &addrLen) != 0) {
    close(fd);
    resolve(@{@"running" : @NO, @"reason" : @"getsockname_failed"});
    return;
  }
  uint16_t boundPort = ntohs(addr.sin_port);
  NSString *token = eduRandomHexToken();

  [_lanFrameCond lock];
  _lanListenFd = fd;
  _lanPort = boundPort;
  _lanLocalIp = ip;
  _lanServerToken = token;
  _lanLatestJpeg = nil;
  _lanLatestWidth = 0;
  _lanLatestHeight = 0;
  _lanLatestSeq.store(0);
  _lanFramesServed.store(0);
  _lanLastViewerTs.store([[NSDate date] timeIntervalSince1970]);
  _lanServerActive.store(true);
  [_lanFrameCond unlock];

  dispatch_async(_lanAcceptQueue, ^{
    while (self->_lanServerActive.load()) {
      struct sockaddr_in clientAddr;
      socklen_t clientLen = sizeof(clientAddr);
      int clientFd = accept(fd, (struct sockaddr *)&clientAddr, &clientLen);
      if (clientFd < 0) {
        if (errno == EINTR && self->_lanServerActive.load()) continue;
        break;
      }
      if (!self->_lanServerActive.load()) {
        close(clientFd);
        break;
      }
      dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        @autoreleasepool {
          [self handleLanClientSocket:clientFd expectedToken:token];
        }
      });
    }
  });

  NSString *frameUrl =
      [NSString stringWithFormat:@"http://%@:%u/frame.jpg?token=%@", ip, boundPort, token];
  NSString *mjpegUrl =
      [NSString stringWithFormat:@"http://%@:%u/stream.mjpeg?token=%@", ip, boundPort, token];
  resolve(@{
    @"running" : @YES,
    @"ip" : ip,
    @"port" : @(boundPort),
    @"frameUrl" : frameUrl,
    @"mjpegUrl" : mjpegUrl,
  });
}

- (void)stopLanPreviewServer {
  _lanServerActive.store(false);
  _lanRtcFeedLastTs.store(0.0);
  [_lanFrameCond lock];
  int fd = _lanListenFd;
  _lanListenFd = -1;
  _lanPort = 0;
  _lanLocalIp = nil;
  _lanServerToken = nil;
  _lanLatestJpeg = nil;
  _lanLatestWidth = 0;
  _lanLatestHeight = 0;
  _lanLatestSeq.store(0);
  [_lanFrameCond broadcast];
  [_lanFrameCond unlock];
  if (fd >= 0) {
    shutdown(fd, SHUT_RDWR);
    close(fd);
  }
}

- (NSDictionary *)lanPreviewStats {
  BOOL running = _lanServerActive.load();
  double now = [[NSDate date] timeIntervalSince1970];
  double lastViewer = _lanLastViewerTs.load();
  NSInteger recentMs = (lastViewer > 0.0) ? (NSInteger)llround(MAX(0.0, (now - lastViewer) * 1000.0)) : -1;
  NSString *frameUrl = @"";
  NSString *mjpegUrl = @"";
  [_lanFrameCond lock];
  if (running && _lanLocalIp.length && _lanPort > 0 && _lanServerToken.length) {
    frameUrl = [NSString
        stringWithFormat:@"http://%@:%u/frame.jpg?token=%@", _lanLocalIp, _lanPort, _lanServerToken];
    mjpegUrl = [NSString
        stringWithFormat:@"http://%@:%u/stream.mjpeg?token=%@", _lanLocalIp, _lanPort, _lanServerToken];
  }
  [_lanFrameCond unlock];
  return @{
    @"running" : @(running),
    @"activeStreams" : @(_lanActiveStreams.load()),
    @"framesServed" : @(_lanFramesServed.load()),
    @"recentViewerMs" : @(recentMs),
    @"frameUrl" : frameUrl,
    @"mjpegUrl" : mjpegUrl,
  };
}

- (void)getLatestLanFrameBase64SinceSeq:(double)sinceSeq
                                maxEdge:(CGFloat)maxEdge
                                quality:(CGFloat)quality
                                resolve:(RCTPromiseResolveBlock)resolve
                                 reject:(RCTPromiseRejectBlock)reject {
  if (_atomicPaused.load()) {
    resolve(@{@"unchanged" : @YES, @"seq" : @(0)});
    return;
  }
  if (maxEdge > 0) _lanTargetMaxEdge.store(MAX(320.0, MIN(1280.0, maxEdge)));
  if (quality > 0) _lanTargetQuality.store(MAX(0.38, MIN(0.88, quality)));
  double now = [[NSDate date] timeIntervalSince1970];
  _lanLastViewerTs.store(now);
  _lanRtcFeedLastTs.store(now);

  uint64_t expectedSeq = (sinceSeq > 0) ? (uint64_t)sinceSeq : 0;
  NSData *jpg = nil;
  uint64_t curSeq = 0;
  NSInteger width = 0;
  NSInteger height = 0;
  [_lanFrameCond lock];
  curSeq = _lanLatestSeq.load();
  if (curSeq > 0 && curSeq != expectedSeq) {
    jpg = _lanLatestJpeg;
    width = _lanLatestWidth;
    height = _lanLatestHeight;
  }
  [_lanFrameCond unlock];

  if (!jpg.length || curSeq == 0 || curSeq == expectedSeq) {
    resolve(@{@"unchanged" : @YES, @"seq" : @((double)curSeq)});
    return;
  }
  NSString *b64 = [jpg base64EncodedStringWithOptions:0];
  resolve(@{
    @"unchanged" : @NO,
    @"seq" : @((double)curSeq),
    @"width" : @(width),
    @"height" : @(height),
    @"bytes" : @(jpg.length),
    @"base64" : b64 ?: @"",
  });
}

- (void)resetDiffState {
  [self scheduleResetDiffState];
}

- (void)applyExposureBiasOnQueue:(float)bias {
  _requestedExposureBias = fmaxf(-1.5f, fminf(1.5f, bias));
  if (!_videoDevice) return;
  float minBias = _videoDevice.minExposureTargetBias;
  float maxBias = _videoDevice.maxExposureTargetBias;
  if (minBias >= maxBias) return;
  float clamped = fmaxf(minBias, fminf(maxBias, _requestedExposureBias));
  NSError *err = nil;
  if ([_videoDevice lockForConfiguration:&err]) {
    [_videoDevice setExposureTargetBias:clamped completionHandler:nil];
    [_videoDevice unlockForConfiguration];
  }
}

- (void)applyZoom:(CGFloat)zoom
      rotationDeg:(NSInteger)rotationDeg
     exposureBias:(NSNumber *_Nullable)exposureBias {
  NSInteger norm = ((rotationDeg % 360) + 360) % 360;
  dispatch_async(_sessionQueue, ^{
    BOOL exposureChanged =
        (exposureBias != nil) && (fabsf([exposureBias floatValue] - self->_requestedExposureBias) > 0.02f);
    BOOL changed =
        (fabs(zoom - self->_requestedZoom) > 0.01) || (norm != self->_rotationDeg) || exposureChanged;
    self->_rotationDeg = norm;
    self->_atomicRotationDeg.store(norm);
    [self applyZoomOnQueue:zoom];
    if (exposureBias != nil) {
      [self applyExposureBiasOnQueue:[exposureBias floatValue]];
    }
    if (changed) {
      [self scheduleResetDiffState];
    }
    dispatch_async(dispatch_get_main_queue(), ^{
      for (EduDeskCameraPreviewUIView *v in self->_previewViews) {
        v.rotationDeg = norm;
      }
    });
  });
}

- (void)handleSessionInterrupted:(NSNotification *)note {
  dispatch_async(_visionQueue, ^{
    [self cancelPendingLiveFrameOnVisionQueueWithCode:@"camera_interrupted"
                                              message:@"Camera interrupted"];
  });
  dispatch_async(_sessionQueue, ^{
    [self cancelPendingPhotoOnQueueWithCode:@"camera_interrupted" message:@"Camera interrupted"];
    [self emitEvent:@{@"type" : @"interrupted"}];
  });
}

- (void)handleSessionInterruptionEnded:(NSNotification *)note {
  dispatch_async(_sessionQueue, ^{
    [self emitEvent:@{@"type" : @"visible"}];
  });
}

- (BOOL)triggerPhotoCaptureOnQueueWithError:(NSString *_Nullable *_Nullable)outError {
  if (!_captureSession.isRunning) {
    if (outError) *outError = @"Camera session is not running";
    return NO;
  }
  AVCaptureConnection *photoConn = [_photoOutput connectionWithMediaType:AVMediaTypeVideo];
  if (!photoConn || !photoConn.isActive || !photoConn.isEnabled) {
    if (outError) *outError = @"Photo output connection is not active";
    return NO;
  }
  if (photoConn.isVideoOrientationSupported) {
    photoConn.videoOrientation = AVCaptureVideoOrientationPortrait;
  }
  AVCapturePhotoSettings *settings = nil;
  if ([_photoOutput.availablePhotoCodecTypes containsObject:AVVideoCodecTypeJPEG]) {
    settings = [AVCapturePhotoSettings
        photoSettingsWithFormat:@{AVVideoCodecKey : AVVideoCodecTypeJPEG}];
  } else {
    settings = [AVCapturePhotoSettings photoSettings];
  }
  if (@available(iOS 13.0, *)) {
    AVCapturePhotoQualityPrioritization maxPrio = _photoOutput.maxPhotoQualityPrioritization;
    AVCapturePhotoQualityPrioritization targetPrio = AVCapturePhotoQualityPrioritizationBalanced;
    settings.photoQualityPrioritization = (targetPrio <= maxPrio) ? targetPrio : maxPrio;
  }
  @try {
    [_photoOutput capturePhotoWithSettings:settings delegate:self];
    return YES;
  } @catch (NSException *ex) {
    if (outError) *outError = ex.reason ?: @"AVCapturePhotoOutput threw exception";
    return NO;
  }
}

- (void)captureStillWithDeskew:(BOOL)deskew
                       maxEdge:(CGFloat)maxEdge
                       quality:(CGFloat)quality
                    returnFile:(BOOL)returnFile
                       resolve:(RCTPromiseResolveBlock)resolve
                        reject:(RCTPromiseRejectBlock)reject {
  dispatch_async(_sessionQueue, ^{
    if (!self->_captureSession.isRunning) {
      reject(@"camera_not_running", @"Camera session is not running", nil);
      return;
    }
    if (self->_pendingResolve != nil) {
      reject(@"camera_busy", @"Another capture is already in progress", nil);
      return;
    }

    NSUUID *token = [NSUUID UUID];
    self->_pendingResolve = resolve;
    self->_pendingReject = reject;
    self->_pendingPhotoToken = token;
    self->_pendingDeskew = deskew;
    self->_pendingReturnFile = returnFile;
    self->_pendingMaxEdge = maxEdge > 0 ? maxEdge : 1600.0;
    self->_pendingQuality = quality > 0.1 && quality <= 1.0 ? quality : 0.84;
    self->_pendingRetryCount = 0;

    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(6.5 * NSEC_PER_SEC)),
                   self->_sessionQueue, ^{
                     if (self->_pendingPhotoToken && [self->_pendingPhotoToken isEqual:token]) {
                       [self cancelPendingPhotoOnQueueWithCode:@"capture_timeout"
                                                       message:@"Photo capture timed out"];
                     }
                   });

    NSString *triggerErr = nil;
    if (![self triggerPhotoCaptureOnQueueWithError:&triggerErr]) {
      [self cancelPendingPhotoOnQueueWithCode:@"capture_failed"
                                      message:triggerErr ?: @"Failed to trigger photo capture"];
    }
  });
}

#pragma mark - Image Transform & Apple Vision Document Deskew

- (CIImage *)applyExtraRotation:(NSInteger)deg toImage:(CIImage *)img {
  if (deg == 90) {
    return [img imageByApplyingOrientation:kCGImagePropertyOrientationRight];
  } else if (deg == 180) {
    return [img imageByApplyingOrientation:kCGImagePropertyOrientationDown];
  } else if (deg == 270) {
    return [img imageByApplyingOrientation:kCGImagePropertyOrientationLeft];
  }
  return img;
}

- (CIImage *)deskewPaperIfDetected:(CIImage *)ciImg {
  VNDetectDocumentSegmentationRequest *req = _docSegRequest;
  VNImageRequestHandler *handler = [[VNImageRequestHandler alloc] initWithCIImage:ciImg options:@{}];
  NSError *err = nil;
  if (![handler performRequests:@[ req ] error:&err]) {
    return ciImg;
  }
  VNRectangleObservation *obs = req.results.firstObject;
  if (!obs || obs.confidence < 0.72f) {
    return ciImg;
  }
  CGRect ext = ciImg.extent;
  CIVector *tl = [CIVector vectorWithX:ext.origin.x + obs.topLeft.x * ext.size.width
                                     Y:ext.origin.y + obs.topLeft.y * ext.size.height];
  CIVector *tr = [CIVector vectorWithX:ext.origin.x + obs.topRight.x * ext.size.width
                                     Y:ext.origin.y + obs.topRight.y * ext.size.height];
  CIVector *bl = [CIVector vectorWithX:ext.origin.x + obs.bottomLeft.x * ext.size.width
                                     Y:ext.origin.y + obs.bottomLeft.y * ext.size.height];
  CIVector *br = [CIVector vectorWithX:ext.origin.x + obs.bottomRight.x * ext.size.width
                                     Y:ext.origin.y + obs.bottomRight.y * ext.size.height];
  CIImage *warped = [ciImg imageByApplyingFilter:@"CIPerspectiveCorrection"
                             withInputParameters:@{
                               @"inputTopLeft" : tl,
                               @"inputTopRight" : tr,
                               @"inputBottomLeft" : bl,
                               @"inputBottomRight" : br,
                             }];
  if (!warped) return ciImg;
  CGRect wExt = warped.extent;
  if (CGRectIsEmpty(wExt) || CGRectIsInfinite(wExt) || !std::isfinite(wExt.size.width) ||
      !std::isfinite(wExt.size.height) || wExt.size.width < 64.0 || wExt.size.height < 64.0 ||
      wExt.size.width > 12000.0 || wExt.size.height > 12000.0) {
    return ciImg;
  }
  return warped;
}

- (float)computeSharpnessScore:(CIImage *)ciImg {
  CGRect ext = ciImg.extent;
  if (CGRectIsEmpty(ext) || CGRectIsInfinite(ext) || ext.size.width < 16.0 ||
      ext.size.height < 16.0) {
    return 100.0f;
  }
  const int W = 128, H = 96;
  CIImage *shifted =
      [ciImg imageByApplyingTransform:CGAffineTransformMakeTranslation(-ext.origin.x, -ext.origin.y)];
  CIImage *scaled =
      [shifted imageByApplyingTransform:CGAffineTransformMakeScale((CGFloat)W / ext.size.width,
                                                                   (CGFloat)H / ext.size.height)];
  std::vector<uint8_t> bytes((size_t)W * (size_t)H * 4u, 0);
  [_photoCiContext render:scaled
                 toBitmap:bytes.data()
                 rowBytes:W * 4
                   bounds:CGRectMake(0, 0, W, H)
                   format:kCIFormatRGBA8
               colorSpace:_rgbColorSpace];

  std::vector<float> luma((size_t)W * (size_t)H, 0.0f);
  for (int i = 0; i < W * H; i++) {
    int b = i * 4;
    luma[i] = 0.299f * bytes[b] + 0.587f * bytes[b + 1] + 0.114f * bytes[b + 2];
  }
  double gradSum = 0.0;
  int count = 0;
  for (int y = 1; y < H - 1; y++) {
    for (int x = 1; x < W - 1; x++) {
      int idx = y * W + x;
      float dx = fabsf(luma[idx + 1] - luma[idx - 1]);
      float dy = fabsf(luma[idx + W] - luma[idx - W]);
      gradSum += (double)(dx + dy);
      count++;
    }
  }
  return count > 0 ? (float)(gradSum / (double)count) : 100.0f;
}

- (CIImage *)enhancePencilLegibility:(CIImage *)ciImg {
  CIImage *cur = ciImg;
  CIImage *hs = [cur imageByApplyingFilter:@"CIHighlightShadowAdjust"
                       withInputParameters:@{
                         @"inputHighlightAmount" : @0.88,
                         @"inputShadowAmount" : @0.14,
                       }];
  if (hs) cur = hs;
  CIImage *cc = [cur imageByApplyingFilter:@"CIColorControls"
                       withInputParameters:@{
                         @"inputContrast" : @1.14,
                         @"inputSaturation" : @0.65,
                         @"inputBrightness" : @0.02,
                       }];
  if (cc) cur = cc;
  CIImage *sharp = [cur imageByApplyingFilter:@"CISharpenLuminance"
                          withInputParameters:@{
                            @"inputSharpness" : @0.42,
                          }];
  if (sharp) cur = sharp;
  return cur;
}

- (NSData *)processCapturedJPEG:(NSData *)rawData
                       rotation:(NSInteger)rotationDeg
                         deskew:(BOOL)deskew
                        maxEdge:(CGFloat)maxEdge
                        quality:(CGFloat)quality
                   outSharpness:(float *_Nullable)outSharpness {
  CIImage *ci = [CIImage imageWithData:rawData options:@{kCIImageApplyOrientationProperty : @YES}];
  if (!ci) return rawData;
  ci = [self applyExtraRotation:rotationDeg toImage:ci];
  if (deskew) {
    ci = [self deskewPaperIfDetected:ci];
  }
  if (outSharpness) {
    *outSharpness = [self computeSharpnessScore:ci];
  }
  if (deskew) {
    ci = [self enhancePencilLegibility:ci];
  }
  CGRect ext = ci.extent;
  if (CGRectIsEmpty(ext) || CGRectIsInfinite(ext) || !std::isfinite(ext.size.width) ||
      !std::isfinite(ext.size.height)) {
    return rawData;
  }
  CGFloat longEdge = MAX(ext.size.width, ext.size.height);
  if (longEdge > maxEdge && longEdge > 1.0) {
    CGFloat scale = maxEdge / longEdge;
    ci = [ci imageByApplyingTransform:CGAffineTransformMakeScale(scale, scale)];
  }
  CGRect outRect = CGRectIntegral(ci.extent);
  if (CGRectIsEmpty(outRect) || CGRectIsInfinite(outRect)) return rawData;
  CIImage *cropped = [ci imageByCroppingToRect:outRect];
  if (outRect.origin.x != 0.0 || outRect.origin.y != 0.0) {
    cropped = [cropped
        imageByApplyingTransform:CGAffineTransformMakeTranslation(-outRect.origin.x,
                                                                  -outRect.origin.y)];
  }
  // 优先走 Metal/CoreImage GPU 直出 JPEG，跳过全尺寸 CPU RGBA CGImage 拷贝（单帧少分配 ~12MB 临时内存）
  NSData *jpeg = [_photoCiContext
      JPEGRepresentationOfImage:cropped
                     colorSpace:_rgbColorSpace
                        options:@{(id)kCGImageDestinationLossyCompressionQuality : @(quality)}];
  if (jpeg.length > 0) {
    return jpeg;
  }
  CGImageRef cgImg =
      [_photoCiContext createCGImage:cropped
                            fromRect:CGRectMake(0, 0, outRect.size.width, outRect.size.height)];
  if (!cgImg) return rawData;
  UIImage *uiImg = [UIImage imageWithCGImage:cgImg];
  CGImageRelease(cgImg);
  jpeg = UIImageJPEGRepresentation(uiImg, quality);
  return jpeg ?: rawData;
}

#pragma mark - AVCapturePhotoCaptureDelegate

// Note: Objective-C AVCapturePhotoCaptureDelegate selector is captureOutput:didFinishProcessingPhoto:error:
// (Swift renames it to photoOutput(_:didFinishProcessingPhoto:error:); using the Swift name in ObjC causes
// AVCapturePhotoOutput to throw NSInvalidArgumentException inside capturePhotoWithSettings:delegate:).
- (void)captureOutput:(AVCapturePhotoOutput *)output
    didFinishProcessingPhoto:(AVCapturePhoto *)photo
                       error:(nullable NSError *)error {
  NSData *rawData = (error == nil) ? [photo fileDataRepresentation] : nil;
  NSString *errDesc = error.localizedDescription;
  dispatch_async(_sessionQueue, ^{
    if (!self->_pendingResolve) return;
    NSUUID *token = self->_pendingPhotoToken;
    BOOL deskew = self->_pendingDeskew;
    BOOL returnFile = self->_pendingReturnFile;
    CGFloat maxEdge = self->_pendingMaxEdge;
    CGFloat quality = self->_pendingQuality;
    NSInteger rot = self->_rotationDeg;
    NSInteger retryCount = self->_pendingRetryCount;

    if (!rawData) {
      [self cancelPendingPhotoOnQueueWithCode:@"capture_failed"
                                      message:errDesc ?: @"No photo data"];
      return;
    }

    // Offload heavy Vision deskew + CoreImage + JPEG encode/file write to _processingQueue
    // so _sessionQueue remains immediately responsive for zoom/rotation/pause/stop.
    dispatch_async(self->_processingQueue, ^{
      @autoreleasepool {
        float sharpness = 100.0f;
        NSData *processed = [self processCapturedJPEG:rawData
                                             rotation:rot
                                               deskew:deskew
                                              maxEdge:maxEdge
                                              quality:quality
                                         outSharpness:&sharpness];

        // If blur-retry will be needed, skip encoding/file write on first attempt.
        BOOL needsRetry = (deskew && sharpness < 4.5f && retryCount == 0);
        NSString *tempFileUri = nil;
        NSString *b64Payload = nil;
        NSUInteger byteCount = processed.length;
        NSError *writeErr = nil;

        if (!needsRetry) {
          if (byteCount == 0) {
            writeErr = [NSError errorWithDomain:@"EduDeskCamera"
                                           code:1
                                       userInfo:@{NSLocalizedDescriptionKey : @"Empty JPEG data"}];
          } else if (returnFile) {
            NSString *fileName =
                [NSString stringWithFormat:@"edu_desk_%@.jpg", [NSUUID UUID].UUIDString];
            NSString *fullPath = [NSTemporaryDirectory() stringByAppendingPathComponent:fileName];
            if ([processed writeToFile:fullPath options:NSDataWritingAtomic error:&writeErr]) {
              tempFileUri = [NSURL fileURLWithPath:fullPath].absoluteString;
            }
          } else {
            NSString *b64 = [processed base64EncodedStringWithOptions:0];
            b64Payload = [NSString stringWithFormat:@"data:image/jpeg;base64,%@", b64];
          }
        }

        dispatch_async(self->_sessionQueue, ^{
          if (!self->_pendingResolve || !self->_pendingPhotoToken ||
              ![self->_pendingPhotoToken isEqual:token]) {
            if (tempFileUri) {
              [self cleanupTempFileUri:tempFileUri];
            }
            return;
          }

          // 本地手抖/失焦门禁: 清晰度偏低时自动中心重对焦补拍 1 次，不浪费云端视觉额度
          if (needsRetry) {
            if (!self->_captureSession.isRunning) {
              [self cancelPendingPhotoOnQueueWithCode:@"camera_stopped"
                                              message:@"Camera stopped before blur retry"];
              return;
            }
            NSUUID *retryToken = [NSUUID UUID];
            self->_pendingPhotoToken = retryToken;
            self->_pendingRetryCount = 1;
            // 为补拍重置独立的 6.5s 超时窗口，避免双次 Vision 拉直叠加触发首帧超时误杀
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(6.5 * NSEC_PER_SEC)),
                           self->_sessionQueue, ^{
                             if (self->_pendingPhotoToken &&
                                 [self->_pendingPhotoToken isEqual:retryToken]) {
                               [self cancelPendingPhotoOnQueueWithCode:@"capture_timeout"
                                                               message:@"Photo retry capture timed out"];
                             }
                           });
            [self refocusCenterOnQueue];
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.32 * NSEC_PER_SEC)),
                           self->_sessionQueue, ^{
                             if (self->_pendingPhotoToken &&
                                 [self->_pendingPhotoToken isEqual:retryToken]) {
                               if (!self->_captureSession.isRunning) {
                                 [self cancelPendingPhotoOnQueueWithCode:@"camera_stopped"
                                                                 message:@"Camera stopped during blur retry"];
                                 return;
                               }
                               NSString *retryErr = nil;
                               if (![self triggerPhotoCaptureOnQueueWithError:&retryErr]) {
                                 [self cancelPendingPhotoOnQueueWithCode:@"capture_failed"
                                                                 message:retryErr ?: @"Retry capture failed"];
                               }
                             }
                           });
            return;
          }

          if (deskew && sharpness < 4.5f) {
            [self emitEvent:@{@"type" : @"low_sharpness"}];
          }

          if (returnFile && !tempFileUri) {
            [self cancelPendingPhotoOnQueueWithCode:@"capture_write_failed"
                                            message:writeErr.localizedDescription
                                                        ?: @"Failed to write temp JPEG"];
            return;
          }

          RCTPromiseResolveBlock resolve = self->_pendingResolve;
          self->_pendingResolve = nil;
          self->_pendingReject = nil;
          self->_pendingPhotoToken = nil;
          self->_pendingRetryCount = 0;

          if (returnFile) {
            resolve(@{@"uri" : tempFileUri, @"bytes" : @(byteCount)});
          } else {
            resolve(b64Payload ?: @"");
          }
        });
      }
    });
  });
}

#pragma mark - AVCaptureMetadataOutputObjectsDelegate (Built-in QR Pairing Scanner)

// Note: Objective-C AVCaptureMetadataOutputObjectsDelegate selector is captureOutput:didOutputMetadataObjects:fromConnection:
- (void)captureOutput:(AVCaptureOutput *)output
    didOutputMetadataObjects:(NSArray<__kindof AVMetadataObject *> *)metadataObjects
              fromConnection:(AVCaptureConnection *)connection {
  if (!_atomicQrScan.load()) return;
  NSTimeInterval now = [[NSDate date] timeIntervalSince1970];
  if (now - _lastQrEmitTs < 1.5) return;

  for (AVMetadataObject *obj in metadataObjects) {
    if (![obj isKindOfClass:[AVMetadataMachineReadableCodeObject class]]) continue;
    NSString *val = ((AVMetadataMachineReadableCodeObject *)obj).stringValue;
    if (!val.length) continue;

    NSString *code = nil;
    NSURLComponents *comps = [NSURLComponents componentsWithString:val];
    if (comps) {
      for (NSURLQueryItem *item in comps.queryItems) {
        if ([item.name isEqualToString:@"code"] && item.value.length >= 4) {
          code = [item.value uppercaseString];
          break;
        }
      }
    }
    if (!code) {
      NSString *trimmed =
          [[val stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]]
              uppercaseString];
      if (trimmed.length >= 4 && trimmed.length <= 10) {
        code = trimmed;
      }
    }
    if (code.length >= 4) {
      _lastQrEmitTs = now;
      [self emitEvent:@{@"type" : @"qr_detected", @"code" : code}];
      break;
    }
  }
}

#pragma mark - 1fps Local Neural Engine Hand Pose & 6x4 Repeated-Erase Detector

- (std::vector<float>)computeLowResGridOnVisionQueue:(CVPixelBufferRef)pixelBuffer {
  CIImage *ci = [CIImage imageWithCVPixelBuffer:pixelBuffer];
  CGFloat w = MAX(1.0, ci.extent.size.width);
  CGFloat h = MAX(1.0, ci.extent.size.height);
  CIImage *scaled =
      [ci imageByApplyingTransform:CGAffineTransformMakeScale(48.0 / w, 36.0 / h)];
  uint8_t bytes[48 * 36 * 4];
  [_visionCiContext render:scaled
                  toBitmap:bytes
                  rowBytes:48 * 4
                    bounds:CGRectMake(0, 0, 48, 36)
                    format:kCIFormatRGBA8
                colorSpace:_rgbColorSpace];

  std::vector<float> grid(48 * 36, 0.0f);
  for (int i = 0; i < 48 * 36; i++) {
    int b = i * 4;
    grid[i] = 0.299f * bytes[b] + 0.587f * bytes[b + 1] + 0.114f * bytes[b + 2];
  }
  return grid;
}

- (BOOL)detectRepeatedEraseOnVisionQueue:(const std::vector<float> &)grid now:(NSTimeInterval)now {
  const int cols = 6, rows = 4;
  float sums[24] = {0};
  int counts[24] = {0};
  for (int y = 0; y < 36; y++) {
    int by = MIN(rows - 1, (y * rows) / 36);
    for (int x = 0; x < 48; x++) {
      int bx = MIN(cols - 1, (x * cols) / 48);
      int idx = by * cols + bx;
      sums[idx] += grid[(size_t)(y * 48 + x)];
      counts[idx] += 1;
    }
  }
  std::vector<float> curBlocks(24, 0.0f);
  for (int i = 0; i < 24; i++) {
    curBlocks[i] = counts[i] > 0 ? sums[i] / counts[i] : 0.0f;
  }
  std::vector<float> prev = _prevSettledBlocks;
  _prevSettledBlocks = curBlocks;
  if (prev.size() != 24) return NO;

  float deltas[24];
  float deltaSum = 0.0f;
  for (int i = 0; i < 24; i++) {
    deltas[i] = curBlocks[i] - prev[i];
    deltaSum += deltas[i];
  }
  float globalShift = deltaSum / 24.0f;
  int localized = 0;
  for (int i = 0; i < 24; i++) {
    if (fabsf(deltas[i] - globalShift) > 6.0f) localized++;
  }
  if (localized < 1 || localized > 6) return NO;

  BOOL repeated = NO;
  for (int i = 0; i < 24; i++) {
    float adj = deltas[i] - globalShift;
    NSNumber *key = @(i);
    if (adj < -6.0f) {
      _darkenedBlockTs[key] = @(now);
    } else if (adj > 6.0f && _darkenedBlockTs[key]) {
      NSTimeInterval lastDark = _darkenedBlockTs[key].doubleValue;
      if (now - lastDark < 120.0) {
        NSMutableArray<NSNumber *> *hist = _eraseHistory[key] ?: [NSMutableArray array];
        NSMutableArray<NSNumber *> *recent = [NSMutableArray array];
        for (NSNumber *ts in hist) {
          if (now - ts.doubleValue < 120.0) [recent addObject:ts];
        }
        [recent addObject:@(now)];
        _eraseHistory[key] = recent;
        if (recent.count >= 2) repeated = YES;
      }
    }
  }
  return repeated;
}

- (void)captureOutput:(AVCaptureOutput *)output
    didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer
           fromConnection:(AVCaptureConnection *)connection {
  if (_atomicPaused.load() || _atomicQrScan.load()) return;

  // 零快门实时抽帧：在 1fps Vision 节流之前直接消费活体 CVPixelBuffer，毫秒级 Metal 编码，彻底绕过 AVCapturePhotoOutput
  if (_pendingLiveResolve != nil) {
    RCTPromiseResolveBlock liveResolve = _pendingLiveResolve;
    RCTPromiseRejectBlock liveReject = _pendingLiveReject;
    CGFloat maxEdge = _pendingLiveMaxEdge;
    CGFloat quality = _pendingLiveQuality;
    _pendingLiveResolve = nil;
    _pendingLiveReject = nil;
    _pendingLiveToken = nil;

    CVPixelBufferRef livePb = CMSampleBufferGetImageBuffer(sampleBuffer);
    if (livePb) {
      CVPixelBufferRetain(livePb);
      NSInteger rotDeg = _atomicRotationDeg.load();
      dispatch_async(_processingQueue, ^{
        @autoreleasepool {
          CIImage *ci = [CIImage imageWithCVPixelBuffer:livePb];
          // 后置摄像头视频缓冲原生为横屏向右，先转正为竖屏再叠加用户旋转角
          ci = [ci imageByApplyingOrientation:kCGImagePropertyOrientationRight];
          ci = [self applyExtraRotation:rotDeg toImage:ci];
          CGRect ext = ci.extent;
          if (CGRectIsEmpty(ext) || CGRectIsInfinite(ext)) {
            CVPixelBufferRelease(livePb);
            liveReject(@"live_invalid_frame", @"Empty live video frame", nil);
            return;
          }
          CGFloat longEdge = MAX(ext.size.width, ext.size.height);
          if (longEdge > maxEdge && longEdge > 1.0) {
            CGFloat scale = maxEdge / longEdge;
            ci = [ci imageByApplyingTransform:CGAffineTransformMakeScale(scale, scale)];
          }
          CGRect outRect = CGRectIntegral(ci.extent);
          CIImage *cropped = [ci imageByCroppingToRect:outRect];
          if (outRect.origin.x != 0.0 || outRect.origin.y != 0.0) {
            cropped = [cropped
                imageByApplyingTransform:CGAffineTransformMakeTranslation(-outRect.origin.x,
                                                                          -outRect.origin.y)];
          }
          NSData *jpeg = [self->_photoCiContext
              JPEGRepresentationOfImage:cropped
                             colorSpace:self->_rgbColorSpace
                                options:@{
                                  (id)kCGImageDestinationLossyCompressionQuality : @(quality)
                                }];
          CVPixelBufferRelease(livePb);
          if (!jpeg.length) {
            liveReject(@"live_encode_failed", @"Failed to encode live JPEG", nil);
            return;
          }
          NSString *name = [NSString
              stringWithFormat:@"edu_desk_live_%@.jpg",
                               [[NSUUID UUID].UUIDString substringToIndex:8]];
          NSString *path = [NSTemporaryDirectory() stringByAppendingPathComponent:name];
          NSError *wErr = nil;
          if (![jpeg writeToFile:path options:NSDataWritingAtomic error:&wErr]) {
            liveReject(@"live_write_failed", wErr.localizedDescription ?: @"Write failed", wErr);
            return;
          }
          NSString *uri = [NSURL fileURLWithPath:path].absoluteString;
          liveResolve(@{@"uri" : uri, @"bytes" : @(jpeg.length)});
        }
      });
    } else if (liveReject) {
      liveReject(@"live_invalid_buffer", @"No pixel buffer available", nil);
    }
  }

  NSTimeInterval now = [[NSDate date] timeIntervalSince1970];

  // 高频局域网 MJPEG + WebRTC DataChannel 共享零双编码喂帧 (默认 ~15fps，无观测端连接时 0 GPU 开销)
  BOOL lanWanted = _lanServerActive.load() || (now - _lanRtcFeedLastTs.load() < 4.0);
  if (lanWanted) {
    BOOL viewerRecent = (_lanActiveStreams.load() > 0) ||
                        (now - _lanLastViewerTs.load() < 8.0) ||
                        (_lanLatestSeq.load() == 0);
    double minInterval = _lanMinIntervalSec.load();
    if (_atomicVisionIntervalSec.load() > 1.5) {
      minInterval = fmax(minInterval, 0.16);
    }
    if (viewerRecent && (now - _lanLastEncodeTs.load() >= minInterval)) {
      bool expectedEnc = false;
      if (_lanEncodeBusy.compare_exchange_strong(expectedEnc, true)) {
        CVPixelBufferRef lanPb = CMSampleBufferGetImageBuffer(sampleBuffer);
        if (lanPb) {
          CVPixelBufferRetain(lanPb);
          _lanLastEncodeTs.store(now);
          NSInteger rotDeg = _atomicRotationDeg.load();
          CGFloat maxEdge = (CGFloat)_lanTargetMaxEdge.load();
          CGFloat quality = (CGFloat)_lanTargetQuality.load();
          dispatch_async(_lanEncodeQueue, ^{
            @autoreleasepool {
              @try {
                if (self->_atomicPaused.load()) return;
                CIImage *ci = [CIImage imageWithCVPixelBuffer:lanPb];
                ci = [ci imageByApplyingOrientation:kCGImagePropertyOrientationRight];
                ci = [self applyExtraRotation:rotDeg toImage:ci];
                CGRect ext = ci.extent;
                if (CGRectIsEmpty(ext) || CGRectIsInfinite(ext)) return;
                CGFloat longEdge = MAX(ext.size.width, ext.size.height);
                if (longEdge > maxEdge && longEdge > 1.0) {
                  CGFloat scale = maxEdge / longEdge;
                  ci = [ci imageByApplyingTransform:CGAffineTransformMakeScale(scale, scale)];
                }
                CGRect outRect = CGRectIntegral(ci.extent);
                CIImage *cropped = [ci imageByCroppingToRect:outRect];
                if (outRect.origin.x != 0.0 || outRect.origin.y != 0.0) {
                  cropped = [cropped
                      imageByApplyingTransform:CGAffineTransformMakeTranslation(-outRect.origin.x,
                                                                                -outRect.origin.y)];
                }
                NSData *jpeg = [self->_lanCiContext
                    JPEGRepresentationOfImage:cropped
                                   colorSpace:self->_rgbColorSpace
                                      options:@{
                                        (id)kCGImageDestinationLossyCompressionQuality : @(quality)
                                      }];
                if (jpeg.length > 0 && !self->_atomicPaused.load()) {
                  [self->_lanFrameCond lock];
                  self->_lanLatestJpeg = jpeg;
                  self->_lanLatestWidth = (NSInteger)llround(outRect.size.width);
                  self->_lanLatestHeight = (NSInteger)llround(outRect.size.height);
                  self->_lanLatestSeq.fetch_add(1);
                  [self->_lanFrameCond broadcast];
                  [self->_lanFrameCond unlock];
                }
              } @finally {
                CVPixelBufferRelease(lanPb);
                self->_lanEncodeBusy.store(false);
              }
            }
          });
        } else {
          _lanEncodeBusy.store(false);
        }
      }
    }
  }

  if (now - _lastSampleTs < _atomicVisionIntervalSec.load()) return;
  bool expected = false;
  if (!_visionBusy.compare_exchange_strong(expected, true)) return;

  @try {
    @autoreleasepool {
      CVPixelBufferRef pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer);
      if (!pixelBuffer) return;
      _lastSampleTs = now;

      // 1. Apple Vision Neural Engine 手部遮挡检测 (运行在独立 _visionQueue，复用请求实例减少逐帧分配)
      VNDetectHumanHandPoseRequest *handReq = _handPoseRequest;
      VNImageRequestHandler *handler =
          [[VNImageRequestHandler alloc] initWithCVPixelBuffer:pixelBuffer
                                                   orientation:kCGImagePropertyOrientationRight
                                                       options:@{}];
      NSError *handErr = nil;
      [handler performRequests:@[ handReq ] error:&handErr];
      BOOL handVisible = (handReq.results.count > 0);

      if (handVisible) {
        _stableSeconds = 0;
        _pendingDraftSync = YES;
        if (!_sessionHandOccluded) {
          _sessionHandOccluded = YES;
          [self emitEvent:@{@"type" : @"hand_occluded"}];
        }
        return;
      }

      // 2. 低分辨率帧差 + 局部反复擦改检测 (纯 C++ std::vector<float>，零 ObjC 对象分配)
      std::vector<float> grid = [self computeLowResGridOnVisionQueue:pixelBuffer];
      if (_prevGridLuma.size() == grid.size() && !grid.empty()) {
        int changed = 0;
        for (size_t i = 0; i < grid.size(); i++) {
          if (fabsf(grid[i] - _prevGridLuma[i]) > 18.0f) {
            changed++;
          }
        }
        float ratio = (float)changed / (float)grid.size();
        // ratio > 0.015f covers both writing strokes and larger motion/page turns
        if (ratio > 0.015f) {
          _stableSeconds = 0;
          _pendingDraftSync = YES;
        } else {
          _stableSeconds += 1;
          if (_sessionHandOccluded && _stableSeconds >= 2) {
            _sessionHandOccluded = NO;
            [self emitEvent:@{@"type" : @"visible"}];
          }
          if (_pendingDraftSync && _stableSeconds >= 2) {
            _pendingDraftSync = NO;
            BOOL isErase = [self detectRepeatedEraseOnVisionQueue:grid now:now];
            [self emitEvent:@{@"type" : isErase ? @"repeated_erase" : @"settled_stroke"}];
          }
        }
      }
      _prevGridLuma = std::move(grid);
    }
  } @finally {
    _visionBusy.store(false);
  }
}

@end

#pragma mark - React Native EventEmitter Module

@implementation EduDeskCameraModule {
  std::atomic<bool> _hasListeners;
}

RCT_EXPORT_MODULE(EduDeskCameraModule)

+ (BOOL)requiresMainQueueSetup {
  return NO;
}

- (NSArray<NSString *> *)supportedEvents {
  return @[ kDeskCameraEventName ];
}

- (void)startObserving {
  _hasListeners.store(true);
  __weak EduDeskCameraModule *weakSelf = self;
  [EduDeskCameraCoordinator shared].eventSink = ^(NSDictionary *payload) {
    EduDeskCameraModule *strongSelf = weakSelf;
    if (strongSelf && strongSelf->_hasListeners.load()) {
      [strongSelf sendEventWithName:kDeskCameraEventName body:payload];
    }
  };
}

- (void)stopObserving {
  _hasListeners.store(false);
  [EduDeskCameraCoordinator shared].eventSink = nil;
}

- (void)invalidate {
  _hasListeners.store(false);
  [EduDeskCameraCoordinator shared].eventSink = nil;
  [super invalidate];
}

RCT_EXPORT_METHOD(setIdleTimerDisabled:(BOOL)disabled) {
  dispatch_async(dispatch_get_main_queue(), ^{
    [UIApplication sharedApplication].idleTimerDisabled = disabled;
  });
}

RCT_EXPORT_METHOD(startCamera:(NSDictionary *)options
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
  BOOL scanQr = [options[@"scanQr"] boolValue];
  [[EduDeskCameraCoordinator shared] startWithScanQr:scanQr
                                          completion:^(BOOL ok, NSString *_Nullable errCode) {
                                            if (ok) {
                                              resolve(@YES);
                                            } else {
                                              reject(errCode ?: @"camera_start_failed",
                                                     @"Failed to start native desk camera",
                                                     nil);
                                            }
                                          }];
}

RCT_EXPORT_METHOD(stopCamera) {
  [[EduDeskCameraCoordinator shared] stop];
}

RCT_EXPORT_METHOD(setQrScanEnabled:(BOOL)enabled) {
  [[EduDeskCameraCoordinator shared] setQrScanEnabled:enabled];
}

RCT_EXPORT_METHOD(setPaused:(BOOL)paused) {
  [[EduDeskCameraCoordinator shared] setPaused:paused];
}

RCT_EXPORT_METHOD(resetDiffState) {
  [[EduDeskCameraCoordinator shared] resetDiffState];
}

RCT_EXPORT_METHOD(setCameraConfig:(NSDictionary *)config) {
  CGFloat zoom = config[@"zoom"] ? [config[@"zoom"] doubleValue] : 1.0;
  NSInteger rotation = config[@"rotation"] ? [config[@"rotation"] integerValue] : 0;
  NSNumber *exposureBias =
      [config[@"exposureBias"] isKindOfClass:[NSNumber class]] ? config[@"exposureBias"] : nil;
  [[EduDeskCameraCoordinator shared] applyZoom:zoom
                                   rotationDeg:rotation
                                  exposureBias:exposureBias];
}

RCT_EXPORT_METHOD(captureStillJpeg:(NSDictionary *)options
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
  BOOL deskew = options[@"deskew"] != nil ? [options[@"deskew"] boolValue] : YES;
  CGFloat maxEdge = options[@"maxEdge"] ? [options[@"maxEdge"] doubleValue] : 1600.0;
  CGFloat quality = options[@"quality"] ? [options[@"quality"] doubleValue] : 0.84;
  [[EduDeskCameraCoordinator shared] captureStillWithDeskew:deskew
                                                    maxEdge:maxEdge
                                                    quality:quality
                                                 returnFile:NO
                                                    resolve:resolve
                                                     reject:reject];
}

RCT_EXPORT_METHOD(captureStillFile:(NSDictionary *)options
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
  BOOL deskew = options[@"deskew"] != nil ? [options[@"deskew"] boolValue] : YES;
  CGFloat maxEdge = options[@"maxEdge"] ? [options[@"maxEdge"] doubleValue] : 1600.0;
  CGFloat quality = options[@"quality"] ? [options[@"quality"] doubleValue] : 0.84;
  [[EduDeskCameraCoordinator shared] captureStillWithDeskew:deskew
                                                    maxEdge:maxEdge
                                                    quality:quality
                                                 returnFile:YES
                                                    resolve:resolve
                                                     reject:reject];
}

RCT_EXPORT_METHOD(grabLiveFrameFile:(NSDictionary *)options
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
  CGFloat maxEdge = options[@"maxEdge"] ? [options[@"maxEdge"] doubleValue] : 720.0;
  CGFloat quality = options[@"quality"] ? [options[@"quality"] doubleValue] : 0.58;
  [[EduDeskCameraCoordinator shared] grabLiveFrameWithMaxEdge:maxEdge
                                                      quality:quality
                                                      resolve:resolve
                                                       reject:reject];
}

RCT_EXPORT_METHOD(startLanPreviewServer:(NSDictionary *)options
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
  CGFloat maxEdge = options[@"maxEdge"] ? [options[@"maxEdge"] doubleValue] : 720.0;
  CGFloat quality = options[@"quality"] ? [options[@"quality"] doubleValue] : 0.62;
  CGFloat fps = options[@"fps"] ? [options[@"fps"] doubleValue] : 15.0;
  [[EduDeskCameraCoordinator shared] startLanPreviewServerWithMaxEdge:maxEdge
                                                              quality:quality
                                                                  fps:fps
                                                              resolve:resolve
                                                               reject:reject];
}

RCT_EXPORT_METHOD(stopLanPreviewServer) {
  [[EduDeskCameraCoordinator shared] stopLanPreviewServer];
}

RCT_EXPORT_METHOD(getLanPreviewStats:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
  resolve([[EduDeskCameraCoordinator shared] lanPreviewStats]);
}

RCT_EXPORT_METHOD(getLatestLanFrameBase64:(NSDictionary *)options
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
  double sinceSeq = options[@"sinceSeq"] ? [options[@"sinceSeq"] doubleValue] : 0.0;
  CGFloat maxEdge = options[@"maxEdge"] ? [options[@"maxEdge"] doubleValue] : 720.0;
  CGFloat quality = options[@"quality"] ? [options[@"quality"] doubleValue] : 0.60;
  [[EduDeskCameraCoordinator shared] getLatestLanFrameBase64SinceSeq:sinceSeq
                                                             maxEdge:maxEdge
                                                             quality:quality
                                                             resolve:resolve
                                                              reject:reject];
}

RCT_EXPORT_METHOD(cleanupTempFile:(NSString *)uri) {
  [[EduDeskCameraCoordinator shared] cleanupTempFileUri:uri];
}

RCT_EXPORT_METHOD(getDeviceTelemetry:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
  dispatch_async(dispatch_get_main_queue(), ^{
    UIDevice *dev = [UIDevice currentDevice];
    if (!dev.batteryMonitoringEnabled) {
      dev.batteryMonitoringEnabled = YES;
    }
    float level = dev.batteryLevel;
    id batteryVal = (level >= 0.0f)
                        ? @((NSInteger)llroundf(fmaxf(0.0f, fminf(1.0f, level)) * 100.0f))
                        : [NSNull null];
    UIDeviceBatteryState bState = dev.batteryState;
    BOOL charging =
        (bState == UIDeviceBatteryStateCharging || bState == UIDeviceBatteryStateFull);

    NSProcessInfoThermalState tState = [NSProcessInfo processInfo].thermalState;
    NSString *thermal = @"nominal";
    switch (tState) {
      case NSProcessInfoThermalStateNominal:
        thermal = @"nominal";
        break;
      case NSProcessInfoThermalStateFair:
        thermal = @"fair";
        break;
      case NSProcessInfoThermalStateSerious:
        thermal = @"serious";
        break;
      case NSProcessInfoThermalStateCritical:
        thermal = @"critical";
        break;
    }
    resolve(@{
      @"batteryPct" : batteryVal,
      @"charging" : @(charging),
      @"thermal" : thermal,
    });
  });
}

RCT_EXPORT_METHOD(saveBase64TempFile:(NSString *)b64
                  filename:(NSString *)filename
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
  if (![b64 isKindOfClass:[NSString class]] || b64.length == 0) {
    reject(@"invalid_payload", @"Empty base64 payload", nil);
    return;
  }
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    @autoreleasepool {
      NSString *cleanB64 = b64;
      NSRange comma = [cleanB64 rangeOfString:@","];
      if (comma.location != NSNotFound && comma.location < 64) {
        cleanB64 = [cleanB64 substringFromIndex:comma.location + 1];
      }
      if (cleanB64.length == 0 || cleanB64.length > 20000000) {
        reject(@"payload_too_large", @"PDF payload exceeds size limit", nil);
        return;
      }
      NSData *data = [[NSData alloc]
          initWithBase64EncodedString:cleanB64
                              options:NSDataBase64DecodingIgnoreUnknownCharacters];
      if (!data || data.length == 0 || data.length > 15 * 1024 * 1024) {
        reject(@"decode_failed", @"Failed to decode PDF base64 data", nil);
        return;
      }
      NSString *rawName = ([filename isKindOfClass:[NSString class]] && filename.length > 0)
                              ? filename.lastPathComponent
                              : @"worksheet.pdf";
      NSCharacterSet *allowed = [NSCharacterSet
          characterSetWithCharactersInString:
              @"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-"];
      NSMutableString *safeStem = [NSMutableString string];
      for (NSUInteger i = 0; i < rawName.length && safeStem.length < 48; i++) {
        unichar ch = [rawName characterAtIndex:i];
        if ([allowed characterIsMember:ch]) {
          [safeStem appendFormat:@"%C", ch];
        }
      }
      if (![[safeStem lowercaseString] hasSuffix:@".pdf"]) {
        [safeStem appendString:@".pdf"];
      }
      NSString *shortId = [[NSUUID UUID].UUIDString substringToIndex:8];
      NSString *finalName = [NSString stringWithFormat:@"edu_desk_ws_%@_%@", shortId, safeStem];
      NSString *fullPath = [NSTemporaryDirectory() stringByAppendingPathComponent:finalName];
      NSError *writeErr = nil;
      if (![data writeToFile:fullPath options:NSDataWritingAtomic error:&writeErr]) {
        reject(@"write_failed",
               writeErr.localizedDescription ?: @"Failed to write temporary PDF",
               writeErr);
        return;
      }
      NSString *uri = [NSURL fileURLWithPath:fullPath].absoluteString;
      resolve(@{@"uri" : uri, @"bytes" : @(data.length)});
    }
  });
}

@end

#pragma mark - React Native Native Preview ViewManager

@implementation EduDeskCameraViewManager

RCT_EXPORT_MODULE(EduDeskCameraView)

- (UIView *)view {
  EduDeskCameraPreviewUIView *view = [[EduDeskCameraPreviewUIView alloc] initWithFrame:CGRectZero];
  [[EduDeskCameraCoordinator shared] registerPreviewView:view];
  return view;
}

@end

#pragma mark - Native Low-Friction Voice Tutor (AVSpeechSynthesizer + On-Device SFSpeechRecognizer)

static NSString *const kDeskVoiceEventName = @"EduDeskVoiceEvent";

@interface EduDeskVoiceCoordinator : NSObject <AVSpeechSynthesizerDelegate>
+ (instancetype)shared;
@property (atomic, copy, nullable) void (^eventSink)(NSDictionary *payload);
@property (atomic, strong, nullable) SFSpeechAudioBufferRecognitionRequest *activeRequest;
- (void)speakText:(NSString *)text rate:(float)rate volume:(float)volume lang:(nullable NSString *)lang;
- (void)stopSpeaking;
- (void)startListeningWithMode:(NSString *)mode
              silenceTimeoutMs:(NSInteger)silenceTimeoutMs
                 maxDurationMs:(NSInteger)maxDurationMs
                  onDeviceOnly:(BOOL)onDeviceOnly
                       resolve:(RCTPromiseResolveBlock)resolve
                        reject:(RCTPromiseRejectBlock)reject;
- (void)stopListeningWithReason:(NSString *)reason;
- (NSDictionary *)capabilities;
@end

@implementation EduDeskVoiceCoordinator {
  dispatch_queue_t _voiceQueue;
  AVSpeechSynthesizer *_synthesizer;
  AVSpeechUtterance *_currentUtterance;
  AVAudioEngine *_audioEngine;
  SFSpeechRecognizer *_recognizer;
  SFSpeechRecognitionTask *_recognitionTask;
  dispatch_source_t _silenceTimer;
  dispatch_source_t _maxTimer;
  BOOL _tapInstalled;
  BOOL _listening;
  std::atomic<bool> _speaking;
  BOOL _finalEmitted;
  NSString *_activeMode;
  NSInteger _silenceTimeoutMs;
  NSInteger _maxDurationMs;
  BOOL _onDeviceOnly;
  NSString *_latestTranscript;
  uint64_t _listenGen;
  std::atomic<uint64_t> _ttsGen;
}

+ (instancetype)shared {
  static EduDeskVoiceCoordinator *instance = nil;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    instance = [[EduDeskVoiceCoordinator alloc] init];
  });
  return instance;
}

- (instancetype)init {
  if (self = [super init]) {
    _voiceQueue = dispatch_queue_create("life.executor.edu.desk.voice", DISPATCH_QUEUE_SERIAL);
    _recognizer = [[SFSpeechRecognizer alloc] initWithLocale:[NSLocale localeWithLocaleIdentifier:@"zh-CN"]];
    _ttsGen.store(0);
    _speaking.store(false);
    _listenGen = 0;
    _activeMode = @"oneshot";
    _latestTranscript = @"";
    [[NSNotificationCenter defaultCenter] addObserver:self
                                             selector:@selector(handleAudioInterruption:)
                                                 name:AVAudioSessionInterruptionNotification
                                               object:nil];
    [[NSNotificationCenter defaultCenter] addObserver:self
                                             selector:@selector(handleDidEnterBackground:)
                                                 name:UIApplicationDidEnterBackgroundNotification
                                               object:nil];
  }
  return self;
}

- (void)dealloc {
  [[NSNotificationCenter defaultCenter] removeObserver:self];
}

- (void)emitEvent:(NSDictionary *)payload {
  void (^sink)(NSDictionary *) = self.eventSink;
  if (sink) {
    sink(payload);
  }
}

- (NSDictionary *)capabilities {
  BOOL speechAvail = (_recognizer != nil && _recognizer.isAvailable);
  BOOL onDevice = NO;
  if (@available(iOS 13.0, *)) {
    onDevice = (_recognizer != nil && _recognizer.supportsOnDeviceRecognition);
  }
  return @{
    @"ttsSupported": @YES,
    @"speechAvailable": @(speechAvail),
    @"onDeviceSupported": @(onDevice),
  };
}

- (void)handleAudioInterruption:(NSNotification *)note {
  NSNumber *typeVal = note.userInfo[AVAudioSessionInterruptionTypeKey];
  if (typeVal && typeVal.unsignedIntegerValue == AVAudioSessionInterruptionTypeBegan) {
    [self stopSpeaking];
    [self stopListeningWithReason:@"interrupted"];
  }
}

- (void)handleDidEnterBackground:(NSNotification *)note {
  [self stopSpeaking];
  [self stopListeningWithReason:@"background"];
}

- (AVSpeechSynthesisVoice *)preferredVoiceForLanguage:(nullable NSString *)lang text:(NSString *)text {
  NSString *targetLang = (lang.length > 0) ? lang : @"zh-CN";
  if (lang.length == 0) {
    // 纯 ASCII 英文单词/句默认切英文音色
    BOOL hasCJK = NO;
    for (NSUInteger i = 0; i < text.length; i++) {
      unichar ch = [text characterAtIndex:i];
      if (ch >= 0x4E00 && ch <= 0x9FFF) {
        hasCJK = YES;
        break;
      }
    }
    if (!hasCJK) {
      targetLang = @"en-US";
    }
  }
  NSString *prefix = [targetLang hasPrefix:@"en"] ? @"en-US" : @"zh-CN";
  NSString *altPrefix = [targetLang hasPrefix:@"en"] ? @"en_US" : @"zh_CN";
  NSArray<AVSpeechSynthesisVoice *> *voices = [AVSpeechSynthesisVoice speechVoices];
  AVSpeechSynthesisVoice *enhanced = nil;
  AVSpeechSynthesisVoice *standard = nil;
  for (AVSpeechSynthesisVoice *v in voices) {
    if (![v.language hasPrefix:prefix] && ![v.language hasPrefix:altPrefix]) {
      continue;
    }
    // 跳过部分 iOS 17/18 上未下载到本地的 Siri Premium 占位音色（会静默无声）
    if ([v.identifier containsString:@".siri."]) {
      continue;
    }
    if (v.quality == AVSpeechSynthesisVoiceQualityEnhanced && !enhanced) {
      enhanced = v;
    } else if (!standard) {
      standard = v;
    }
  }
  return enhanced ?: (standard ?: [AVSpeechSynthesisVoice voiceWithLanguage:prefix]);
}

- (void)speakText:(NSString *)text rate:(float)rate volume:(float)volume lang:(nullable NSString *)lang {
  NSString *trimmed = [text stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
  if (trimmed.length == 0) {
    return;
  }
  // 先置 _speaking=true 再停麦克风，防止 _voiceQueue 异步 setActive:NO 打断即将开始的朗读
  _speaking.store(true);
  [self stopListeningWithReason:@"tts_barge_in"];

  uint64_t gen = _ttsGen.fetch_add(1) + 1;
  float safeRate = fmaxf(AVSpeechUtteranceMinimumSpeechRate,
                         fminf(AVSpeechUtteranceMaximumSpeechRate, rate > 0 ? rate : 0.48f));
  float safeVol = fmaxf(0.1f, fminf(1.0f, volume > 0 ? volume : 0.9f));

  dispatch_async(dispatch_get_main_queue(), ^{
    if (self->_ttsGen.load() != gen) {
      return;
    }
    NSError *sessErr = nil;
    AVAudioSession *session = [AVAudioSession sharedInstance];
    BOOL ok = [session setCategory:AVAudioSessionCategoryPlayback
                              mode:AVAudioSessionModeSpokenAudio
                           options:AVAudioSessionCategoryOptionDuckOthers | AVAudioSessionCategoryOptionMixWithOthers
                             error:&sessErr];
    if (!ok) {
      sessErr = nil;
      [session setCategory:AVAudioSessionCategoryPlayback error:&sessErr];
    }
    sessErr = nil;
    [session setActive:YES error:&sessErr];

    if (!self->_synthesizer) {
      self->_synthesizer = [[AVSpeechSynthesizer alloc] init];
      self->_synthesizer.delegate = self;
      if (@available(iOS 13.0, *)) {
        self->_synthesizer.usesApplicationAudioSession = YES;
      }
    }

    BOOL needDelay = NO;
    if (self->_synthesizer.isSpeaking || self->_synthesizer.isPaused) {
      self->_currentUtterance = nil;
      [self->_synthesizer stopSpeakingAtBoundary:AVSpeechBoundaryImmediate];
      needDelay = YES;
    }

    dispatch_block_t startBlock = ^{
      if (self->_ttsGen.load() != gen) {
        return;
      }
      AVSpeechUtterance *utt = [AVSpeechUtterance speechUtteranceWithString:trimmed];
      utt.voice = [self preferredVoiceForLanguage:lang text:trimmed];
      utt.rate = safeRate;
      utt.volume = safeVol;
      utt.pitchMultiplier = 1.02f;
      self->_currentUtterance = utt;
      self->_speaking.store(true);
      [self emitEvent:@{ @"type": @"tts_start" }];
      [self->_synthesizer speakUtterance:utt];
    };

    if (needDelay) {
      // 规避 iOS 16+ 同帧 stopSpeaking + speakUtterance 静默吞音缺陷
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(60 * NSEC_PER_MSEC)),
                     dispatch_get_main_queue(),
                     startBlock);
    } else {
      startBlock();
    }
  });
}

- (void)stopSpeaking {
  _ttsGen.fetch_add(1);
  _speaking.store(false);
  dispatch_async(dispatch_get_main_queue(), ^{
    BOOL wasSpeaking = (self->_synthesizer && (self->_synthesizer.isSpeaking || self->_synthesizer.isPaused));
    self->_currentUtterance = nil;
    if (wasSpeaking) {
      [self->_synthesizer stopSpeakingAtBoundary:AVSpeechBoundaryImmediate];
    }
    self->_speaking.store(false);
    if (wasSpeaking) {
      [self emitEvent:@{ @"type": @"tts_finish", @"cancelled": @YES }];
    }
  });
}

- (void)speechSynthesizer:(AVSpeechSynthesizer *)synthesizer
    didFinishSpeechUtterance:(AVSpeechUtterance *)utterance {
  if (self->_currentUtterance && self->_currentUtterance != utterance) {
    return;
  }
  self->_currentUtterance = nil;
  _speaking.store(false);
  [self emitEvent:@{ @"type": @"tts_finish", @"cancelled": @NO }];
}

- (void)speechSynthesizer:(AVSpeechSynthesizer *)synthesizer
    didCancelSpeechUtterance:(AVSpeechUtterance *)utterance {
  if (self->_currentUtterance && self->_currentUtterance != utterance) {
    return;
  }
  self->_currentUtterance = nil;
  _speaking.store(false);
  [self emitEvent:@{ @"type": @"tts_finish", @"cancelled": @YES }];
}

- (void)cancelTimersLocked {
  if (_silenceTimer) {
    dispatch_source_cancel(_silenceTimer);
    _silenceTimer = nil;
  }
  if (_maxTimer) {
    dispatch_source_cancel(_maxTimer);
    _maxTimer = nil;
  }
}

- (void)teardownAudioLockedShouldDeactivate:(BOOL)deactivate {
  [self cancelTimersLocked];
  SFSpeechAudioBufferRecognitionRequest *prevReq = self.activeRequest;
  self.activeRequest = nil;
  if (prevReq) {
    [prevReq endAudio];
  }
  if (_recognitionTask) {
    [_recognitionTask cancel];
    _recognitionTask = nil;
  }
  if (_audioEngine) {
    if (_tapInstalled) {
      @try {
        [_audioEngine.inputNode removeTapOnBus:0];
      } @catch (NSException *ignored) {
      }
      _tapInstalled = NO;
    }
    if (_audioEngine.isRunning) {
      [_audioEngine stop];
    }
    _audioEngine = nil;
  }
  _listening = NO;
  if (deactivate && !_speaking.load()) {
    NSError *err = nil;
    [[AVAudioSession sharedInstance] setActive:NO
                                   withOptions:AVAudioSessionSetActiveOptionNotifyOthersOnDeactivation
                                         error:&err];
  }
}

- (void)armSilenceTimerLockedForGen:(uint64_t)gen {
  if (_silenceTimer) {
    dispatch_source_cancel(_silenceTimer);
    _silenceTimer = nil;
  }
  NSInteger delayMs = MAX(800, MIN(4000, _silenceTimeoutMs));
  dispatch_source_t timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, _voiceQueue);
  dispatch_source_set_timer(timer,
                            dispatch_time(DISPATCH_TIME_NOW, (int64_t)delayMs * NSEC_PER_MSEC),
                            DISPATCH_TIME_FOREVER,
                            80 * NSEC_PER_MSEC);
  __weak __typeof__(self) weakSelf = self;
  dispatch_source_set_event_handler(timer, ^{
    __strong __typeof__(self) strongSelf = weakSelf;
    if (!strongSelf || !strongSelf->_listening || strongSelf->_listenGen != gen) {
      return;
    }
    NSString *text = [strongSelf->_latestTranscript
        stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (text.length > 0 && !strongSelf->_finalEmitted) {
      strongSelf->_finalEmitted = YES;
      NSString *mode = strongSelf->_activeMode ?: @"oneshot";
      [strongSelf emitEvent:@{
        @"type": @"final",
        @"text": text,
        @"mode": mode,
        @"reason": @"silence",
      }];
      if ([mode isEqualToString:@"wake"]) {
        // 唤醒模式收到完整短句后自动重启新一轮识别任务，清空旧上下文且避开 60 秒时长上限
        [strongSelf restartRecognitionTaskLockedForGen:gen];
      } else {
        [strongSelf teardownAudioLockedShouldDeactivate:YES];
        [strongSelf emitEvent:@{ @"type": @"listening_stop", @"reason": @"silence" }];
      }
    }
  });
  _silenceTimer = timer;
  dispatch_resume(timer);
}

- (void)armMaxTimerLockedForGen:(uint64_t)gen {
  if (_maxTimer) {
    dispatch_source_cancel(_maxTimer);
    _maxTimer = nil;
  }
  NSInteger limitMs = [_activeMode isEqualToString:@"wake"]
                          ? 48000
                          : MAX(3000, MIN(20000, _maxDurationMs));
  dispatch_source_t timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, _voiceQueue);
  dispatch_source_set_timer(timer,
                            dispatch_time(DISPATCH_TIME_NOW, (int64_t)limitMs * NSEC_PER_MSEC),
                            DISPATCH_TIME_FOREVER,
                            200 * NSEC_PER_MSEC);
  __weak __typeof__(self) weakSelf = self;
  dispatch_source_set_event_handler(timer, ^{
    __strong __typeof__(self) strongSelf = weakSelf;
    if (!strongSelf || !strongSelf->_listening || strongSelf->_listenGen != gen) {
      return;
    }
    NSString *mode = strongSelf->_activeMode ?: @"oneshot";
    if ([mode isEqualToString:@"wake"]) {
      [strongSelf restartRecognitionTaskLockedForGen:gen];
      return;
    }
    NSString *text = [strongSelf->_latestTranscript
        stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (text.length > 0 && !strongSelf->_finalEmitted) {
      strongSelf->_finalEmitted = YES;
      [strongSelf emitEvent:@{
        @"type": @"final",
        @"text": text,
        @"mode": mode,
        @"reason": @"max_duration",
      }];
    }
    [strongSelf teardownAudioLockedShouldDeactivate:YES];
    [strongSelf emitEvent:@{ @"type": @"listening_stop", @"reason": @"max_duration" }];
  });
  _maxTimer = timer;
  dispatch_resume(timer);
}

- (BOOL)beginRecognitionTaskLockedForGen:(uint64_t)gen errorCode:(NSString **)outErrCode {
  if (!_recognizer || !_recognizer.isAvailable) {
    if (outErrCode) *outErrCode = @"speech_unavailable";
    return NO;
  }
  BOOL supportsOnDevice = NO;
  if (@available(iOS 13.0, *)) {
    supportsOnDevice = _recognizer.supportsOnDeviceRecognition;
  }
  if (_onDeviceOnly && !supportsOnDevice) {
    if (outErrCode) *outErrCode = @"on_device_speech_unavailable";
    return NO;
  }

  _latestTranscript = @"";
  _finalEmitted = NO;

  SFSpeechAudioBufferRecognitionRequest *req = [[SFSpeechAudioBufferRecognitionRequest alloc] init];
  req.shouldReportPartialResults = YES;
  if (@available(iOS 13.0, *)) {
    if (supportsOnDevice) {
      req.requiresOnDeviceRecognition = YES;
    }
  }
  self.activeRequest = req;

  __weak __typeof__(self) weakSelf = self;
  _recognitionTask = [_recognizer
      recognitionTaskWithRequest:req
                   resultHandler:^(SFSpeechRecognitionResult *_Nullable result,
                                   NSError *_Nullable error) {
                     __strong __typeof__(self) strongSelf = weakSelf;
                     if (!strongSelf) return;
                     dispatch_async(strongSelf->_voiceQueue, ^{
                       if (!strongSelf->_listening || strongSelf->_listenGen != gen) {
                         return;
                       }
                       if (result) {
                         NSString *text = [result.bestTranscription.formattedString
                             stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
                         if (text.length > 0 && ![text isEqualToString:strongSelf->_latestTranscript]) {
                           strongSelf->_latestTranscript = text;
                           [strongSelf emitEvent:@{
                             @"type": @"partial",
                             @"text": text,
                             @"mode": strongSelf->_activeMode ?: @"oneshot",
                           }];
                           [strongSelf armSilenceTimerLockedForGen:gen];
                         }
                         if (result.isFinal && text.length > 0 && !strongSelf->_finalEmitted) {
                           strongSelf->_finalEmitted = YES;
                           NSString *mode = strongSelf->_activeMode ?: @"oneshot";
                           [strongSelf emitEvent:@{
                             @"type": @"final",
                             @"text": text,
                             @"mode": mode,
                             @"reason": @"final",
                           }];
                           if ([mode isEqualToString:@"wake"]) {
                             [strongSelf restartRecognitionTaskLockedForGen:gen];
                           } else {
                             [strongSelf teardownAudioLockedShouldDeactivate:YES];
                             [strongSelf emitEvent:@{
                               @"type": @"listening_stop",
                               @"reason": @"final",
                             }];
                           }
                           return;
                         }
                       }
                       if (error) {
                         NSString *mode = strongSelf->_activeMode ?: @"oneshot";
                         if ([mode isEqualToString:@"wake"] && error.code == 1110) {
                           // 1110 = 无语音超时，在唤醒模式静默续跑
                           [strongSelf restartRecognitionTaskLockedForGen:gen];
                           return;
                         }
                         NSString *fallbackText = [strongSelf->_latestTranscript
                             stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
                         if (fallbackText.length > 0 && !strongSelf->_finalEmitted) {
                           strongSelf->_finalEmitted = YES;
                           [strongSelf emitEvent:@{
                             @"type": @"final",
                             @"text": fallbackText,
                             @"mode": mode,
                             @"reason": @"final",
                           }];
                         } else if (![mode isEqualToString:@"wake"]) {
                           [strongSelf emitEvent:@{
                             @"type": @"error",
                             @"code": @"speech_recognition_error",
                             @"message": error.localizedDescription ?: @"语音识别中断",
                           }];
                         }
                         [strongSelf teardownAudioLockedShouldDeactivate:YES];
                         [strongSelf emitEvent:@{
                           @"type": @"listening_stop",
                           @"reason": @"error",
                         }];
                       }
                     });
                   }];

  [self armMaxTimerLockedForGen:gen];
  return YES;
}

- (void)restartRecognitionTaskLockedForGen:(uint64_t)gen {
  if (!_listening || _listenGen != gen) return;
  [self cancelTimersLocked];
  SFSpeechAudioBufferRecognitionRequest *prevReq = self.activeRequest;
  self.activeRequest = nil;
  if (prevReq) {
    [prevReq endAudio];
  }
  if (_recognitionTask) {
    [_recognitionTask cancel];
    _recognitionTask = nil;
  }
  NSString *errCode = nil;
  if (![self beginRecognitionTaskLockedForGen:gen errorCode:&errCode]) {
    [self teardownAudioLockedShouldDeactivate:YES];
    [self emitEvent:@{ @"type": @"listening_stop", @"reason": errCode ?: @"restart_failed" }];
  }
}

- (void)startListeningWithMode:(NSString *)mode
              silenceTimeoutMs:(NSInteger)silenceTimeoutMs
                 maxDurationMs:(NSInteger)maxDurationMs
                  onDeviceOnly:(BOOL)onDeviceOnly
                       resolve:(RCTPromiseResolveBlock)resolve
                        reject:(RCTPromiseRejectBlock)reject {
  [self stopSpeaking];

  void (^afterSpeechAuth)(SFSpeechRecognizerAuthorizationStatus) = ^(SFSpeechRecognizerAuthorizationStatus status) {
    if (status != SFSpeechRecognizerAuthorizationStatusAuthorized) {
      reject(@"speech_permission_denied", @"请在系统设置中开启语音识别权限", nil);
      return;
    }
    [[AVAudioSession sharedInstance] requestRecordPermission:^(BOOL granted) {
      if (!granted) {
        reject(@"mic_permission_denied", @"请在系统设置中开启麦克风权限", nil);
        return;
      }
      dispatch_async(self->_voiceQueue, ^{
        [self teardownAudioLockedShouldDeactivate:NO];
        self->_listenGen += 1;
        uint64_t gen = self->_listenGen;
        self->_activeMode = [mode isEqualToString:@"wake"] ? @"wake" : @"oneshot";
        self->_silenceTimeoutMs = silenceTimeoutMs > 0 ? silenceTimeoutMs : 1600;
        self->_maxDurationMs = maxDurationMs > 0 ? maxDurationMs : 12000;
        self->_onDeviceOnly = onDeviceOnly;

        NSError *sessErr = nil;
        AVAudioSession *session = [AVAudioSession sharedInstance];
        [session setCategory:AVAudioSessionCategoryPlayAndRecord
                        mode:AVAudioSessionModeMeasurement
                     options:AVAudioSessionCategoryOptionDefaultToSpeaker |
                             AVAudioSessionCategoryOptionAllowBluetooth |
                             AVAudioSessionCategoryOptionDuckOthers
                       error:&sessErr];
        [session setActive:YES
               withOptions:AVAudioSessionSetActiveOptionNotifyOthersOnDeactivation
                     error:&sessErr];
        if (sessErr) {
          reject(@"audio_session_failed", sessErr.localizedDescription ?: @"音频会话启动失败", nil);
          return;
        }

        self->_audioEngine = [[AVAudioEngine alloc] init];
        AVAudioInputNode *inputNode = self->_audioEngine.inputNode;
        AVAudioFormat *format = [inputNode outputFormatForBus:0];
        if (!format || format.sampleRate <= 0 || format.channelCount == 0) {
          [self teardownAudioLockedShouldDeactivate:YES];
          reject(@"audio_input_unavailable", @"当前设备无可用麦克风输入", nil);
          return;
        }

        NSString *recErrCode = nil;
        self->_listening = YES;
        if (![self beginRecognitionTaskLockedForGen:gen errorCode:&recErrCode]) {
          [self teardownAudioLockedShouldDeactivate:YES];
          reject(recErrCode ?: @"speech_unavailable", @"端侧中文语音识别暂不可用", nil);
          return;
        }

        __weak __typeof__(self) weakSelf = self;
        [inputNode installTapOnBus:0
                        bufferSize:1024
                            format:format
                             block:^(AVAudioPCMBuffer *buffer, AVAudioTime *when) {
                               __strong __typeof__(self) strongSelf = weakSelf;
                               if (!strongSelf) return;
                               SFSpeechAudioBufferRecognitionRequest *req = strongSelf.activeRequest;
                               if (req) {
                                 [req appendAudioPCMBuffer:buffer];
                               }
                             }];
        self->_tapInstalled = YES;

        [self->_audioEngine prepare];
        NSError *startErr = nil;
        BOOL ok = [self->_audioEngine startAndReturnError:&startErr];
        if (!ok || startErr) {
          [self teardownAudioLockedShouldDeactivate:YES];
          reject(@"audio_engine_start_failed", startErr.localizedDescription ?: @"麦克风启动失败", nil);
          return;
        }

        [self emitEvent:@{
          @"type": @"listening_start",
          @"mode": self->_activeMode,
        }];
        resolve(@YES);
      });
    }];
  };

  SFSpeechRecognizerAuthorizationStatus cur = [SFSpeechRecognizer authorizationStatus];
  if (cur == SFSpeechRecognizerAuthorizationStatusNotDetermined) {
    [SFSpeechRecognizer requestAuthorization:afterSpeechAuth];
  } else {
    afterSpeechAuth(cur);
  }
}

- (void)stopListeningWithReason:(NSString *)reason {
  dispatch_async(_voiceQueue, ^{
    BOOL wasListening = self->_listening;
    self->_listenGen += 1;
    [self teardownAudioLockedShouldDeactivate:YES];
    if (wasListening) {
      [self emitEvent:@{
        @"type": @"listening_stop",
        @"reason": reason ?: @"manual",
      }];
    }
  });
}

@end

@implementation EduDeskVoiceModule {
  BOOL _hasListeners;
}

RCT_EXPORT_MODULE(EduDeskVoiceModule)

+ (BOOL)requiresMainQueueSetup {
  return NO;
}

- (NSArray<NSString *> *)supportedEvents {
  return @[ kDeskVoiceEventName ];
}

- (void)startObserving {
  _hasListeners = YES;
  __weak __typeof__(self) weakSelf = self;
  [EduDeskVoiceCoordinator shared].eventSink = ^(NSDictionary *payload) {
    __strong __typeof__(self) strongSelf = weakSelf;
    if (strongSelf && strongSelf->_hasListeners) {
      [strongSelf sendEventWithName:kDeskVoiceEventName body:payload];
    }
  };
}

- (void)stopObserving {
  _hasListeners = NO;
  [EduDeskVoiceCoordinator shared].eventSink = nil;
}

- (void)invalidate {
  _hasListeners = NO;
  [EduDeskVoiceCoordinator shared].eventSink = nil;
  [[EduDeskVoiceCoordinator shared] stopSpeaking];
  [[EduDeskVoiceCoordinator shared] stopListeningWithReason:@"invalidate"];
  [super invalidate];
}

RCT_EXPORT_METHOD(getCapabilities:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
  resolve([[EduDeskVoiceCoordinator shared] capabilities]);
}

RCT_EXPORT_METHOD(speak:(NSString *)text options:(NSDictionary *)options) {
  float rate = options[@"rate"] ? [options[@"rate"] floatValue] : 0.48f;
  float volume = options[@"volume"] ? [options[@"volume"] floatValue] : 0.9f;
  NSString *lang = [options[@"lang"] isKindOfClass:[NSString class]] ? options[@"lang"] : nil;
  [[EduDeskVoiceCoordinator shared] speakText:text rate:rate volume:volume lang:lang];
}

RCT_EXPORT_METHOD(stopSpeaking) {
  [[EduDeskVoiceCoordinator shared] stopSpeaking];
}

RCT_EXPORT_METHOD(startListening:(NSDictionary *)options
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
  NSString *mode = [options[@"mode"] isKindOfClass:[NSString class]] ? options[@"mode"] : @"oneshot";
  NSInteger silenceMs = options[@"silenceTimeoutMs"] ? [options[@"silenceTimeoutMs"] integerValue] : 1600;
  NSInteger maxMs = options[@"maxDurationMs"] ? [options[@"maxDurationMs"] integerValue] : 12000;
  BOOL onDeviceOnly = options[@"onDeviceOnly"] != nil ? [options[@"onDeviceOnly"] boolValue] : NO;
  [[EduDeskVoiceCoordinator shared] startListeningWithMode:mode
                                          silenceTimeoutMs:silenceMs
                                             maxDurationMs:maxMs
                                              onDeviceOnly:onDeviceOnly
                                                   resolve:resolve
                                                    reject:reject];
}

RCT_EXPORT_METHOD(stopListening) {
  [[EduDeskVoiceCoordinator shared] stopListeningWithReason:@"manual"];
}

@end
