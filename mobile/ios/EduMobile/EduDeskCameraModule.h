#import <React/RCTBridgeModule.h>
#import <React/RCTEventEmitter.h>
#import <React/RCTViewManager.h>

@interface EduDeskCameraModule : RCTEventEmitter <RCTBridgeModule>
@end

@interface EduDeskCameraViewManager : RCTViewManager
@end

@interface EduDeskVoiceModule : RCTEventEmitter <RCTBridgeModule>
@end
