#import "AppDelegate.h"

#import <React/RCTBundleURLProvider.h>
#import <React/RCTConstants.h>
#import <React/RCTLinkingManager.h>

@implementation AppDelegate

- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)launchOptions
{
  self.moduleName = @"EduMobile";
  // You can add your custom initial props in the dictionary below.
  // They will be passed down to the ViewController used by React Native.
  self.initialProps = @{};
  // Adopt UIScene lifecycle (required on iOS 27 SDK, iPhone Duo dynamic folding, and iPadOS multitasking).
  self.automaticallyLoadReactNativeWindow = NO;
  self.storedLaunchOptions = launchOptions;

  return [super application:application didFinishLaunchingWithOptions:launchOptions];
}

- (UISceneConfiguration *)application:(UIApplication *)application
    configurationForConnectingSceneSession:(UISceneSession *)connectingSceneSession
                                   options:(UISceneConnectionOptions *)options
{
  UISceneConfiguration *config =
      [[UISceneConfiguration alloc] initWithName:@"Default Configuration"
                                     sessionRole:connectingSceneSession.role];
  config.delegateClass = [EduSceneDelegate class];
  return config;
}

- (NSURL *)sourceURLForBridge:(RCTBridge *)bridge
{
  return [self bundleURL];
}

- (NSURL *)bundleURL
{
#if DEBUG
  return [[RCTBundleURLProvider sharedSettings] jsBundleURLForBundleRoot:@"index"];
#else
  return [[NSBundle mainBundle] URLForResource:@"main" withExtension:@"jsbundle"];
#endif
}

@end

@implementation EduSceneDelegate

- (void)scene:(UIScene *)scene
    willConnectToSession:(UISceneSession *)session
                 options:(UISceneConnectionOptions *)connectionOptions
{
  if (![scene isKindOfClass:[UIWindowScene class]]) {
    return;
  }
  UIWindowScene *windowScene = (UIWindowScene *)scene;
  AppDelegate *appDelegate = (AppDelegate *)UIApplication.sharedApplication.delegate;

  UIWindow *window = [[UIWindow alloc] initWithWindowScene:windowScene];
  UIView *rootView = [appDelegate.rootViewFactory viewWithModuleName:appDelegate.moduleName
                                                   initialProperties:appDelegate.initialProps
                                                       launchOptions:appDelegate.storedLaunchOptions];
  UIViewController *rootViewController = [appDelegate createRootViewController];
  [appDelegate setRootView:rootView toRootViewController:rootViewController];
  window.rootViewController = rootViewController;

  self.window = window;
  appDelegate.window = window;
  [window makeKeyAndVisible];

  for (UIOpenURLContext *ctx in connectionOptions.URLContexts) {
    if (ctx.URL) {
      [RCTLinkingManager application:UIApplication.sharedApplication openURL:ctx.URL options:@{}];
      break;
    }
  }
}

- (void)windowScene:(UIWindowScene *)windowScene
    didUpdateCoordinateSpace:(id<UICoordinateSpace>)previousCoordinateSpace
        interfaceOrientation:(UIInterfaceOrientation)previousInterfaceOrientation
             traitCollection:(UITraitCollection *)previousTraitCollection
{
  [self.window.rootViewController.view setNeedsLayout];
  [[NSNotificationCenter defaultCenter]
      postNotificationName:RCTWindowFrameDidChangeNotification
                    object:UIApplication.sharedApplication.delegate];
}

- (void)sceneWillEnterForeground:(UIScene *)scene
{
  [self.window.rootViewController.view setNeedsLayout];
  [[NSNotificationCenter defaultCenter]
      postNotificationName:RCTWindowFrameDidChangeNotification
                    object:UIApplication.sharedApplication.delegate];
}

- (void)scene:(UIScene *)scene openURLContexts:(NSSet<UIOpenURLContext *> *)URLContexts
{
  for (UIOpenURLContext *ctx in URLContexts) {
    if (ctx.URL) {
      [RCTLinkingManager application:UIApplication.sharedApplication openURL:ctx.URL options:@{}];
    }
  }
}

- (void)sceneDidDisconnect:(UIScene *)scene
{
  AppDelegate *appDelegate = (AppDelegate *)UIApplication.sharedApplication.delegate;
  if (appDelegate.window == self.window) {
    self.window = nil;
  }
}

@end
