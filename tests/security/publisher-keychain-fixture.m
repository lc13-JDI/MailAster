// Linked only into the synthetic integration test's native executable. The
// production launcher and credential operations stay unchanged. No query here
// can address the login keychain or another service's generic-password item.
#import <Cocoa/Cocoa.h>
#import <Security/Security.h>
#import <unistd.h>

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
static SecKeychainRef fixtureKeychain(BOOL create) {
    Boolean allowed = true;
    if (SecKeychainGetUserInteractionAllowed(&allowed) != errSecSuccess || allowed) _exit(70);
    const char *path = FIXTURE_KEYCHAIN_PATH;
    NSString *filename = @(path);
    if (![filename.lastPathComponent isEqual:@"synthetic-archive.keychain-db"] ||
        [filename containsString:@"/login.keychain"] || !filename.isAbsolutePath) _exit(71);
    const char *password = FIXTURE_KEYCHAIN_PASSWORD;
    SecKeychainRef keychain = NULL;
    OSStatus status = create
        ? SecKeychainCreate(path, (UInt32)strlen(password), password, false, NULL, &keychain)
        : SecKeychainOpen(path, &keychain);
    if (status != errSecSuccess || !keychain) _exit(72);
    // Even the foreign-publisher test knows the fixture keychain password.
    // It must be the item's ACL, not a locked database, that denies its read.
    if (SecKeychainUnlock(keychain, (UInt32)strlen(password), password, true) != errSecSuccess) _exit(73);
    SecKeychainStatus state = 0;
    if (SecKeychainGetStatus(keychain, &state) != errSecSuccess || !(state & kSecUnlockStateStatus)) _exit(74);
    return keychain;
}

static NSMutableDictionary *scoped(CFDictionaryRef query) {
    NSMutableDictionary *copy = [(__bridge NSDictionary *)query mutableCopy];
    if (![copy[(__bridge id)kSecClass] isEqual:(__bridge id)kSecClassGenericPassword] ||
        ![copy[(__bridge id)kSecAttrService] isEqual:@"io.github.lc13-jdi.mailaster"] ||
        ![copy[(__bridge id)kSecAttrAccount] isEqual:@"786a7b09-9845-47c1-81d1-c4decf20cdfd"] ||
        ![copy[(__bridge id)kSecUseDataProtectionKeychain] isEqual:@NO]) _exit(75);
    copy[(__bridge id)kSecAttrService] = @"org.example.synthetic-publisher-upgrade";
    return copy;
}

static OSStatus fixtureAdd(CFDictionaryRef query, CFTypeRef *result) {
    NSMutableDictionary *copy = scoped(query);
    SecKeychainRef store = fixtureKeychain(YES);
    copy[(__bridge id)kSecUseKeychain] = (__bridge id)store;
    OSStatus status = SecItemAdd((__bridge CFDictionaryRef)copy, result);
    CFRelease(store);
    return status;
}

static OSStatus fixtureCopy(CFDictionaryRef query, CFTypeRef *result) {
    NSMutableDictionary *copy = scoped(query);
    SecKeychainRef store = fixtureKeychain(NO);
    copy[(__bridge id)kSecMatchSearchList] = @[(__bridge id)store];
    OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)copy, result);
    CFRelease(store);
    return status;
}
#pragma clang diagnostic pop

@interface NoFixtureWindow : NSObject
+ (NSApplication *)sharedApplication;
@end
@implementation NoFixtureWindow
+ (NSApplication *)sharedApplication { _exit(76); }
@end

static OSStatus forbiddenDelete(CFDictionaryRef query) { _exit(77); }
int confirmMailAsterReview(NSString *review) { _exit(78); }
#define NSApplication NoFixtureWindow
#define SecItemAdd fixtureAdd
#define SecItemCopyMatching fixtureCopy
#define SecItemDelete forbiddenDelete
#import "../../native/keychain.m"
