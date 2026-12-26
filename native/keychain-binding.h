#import <Foundation/Foundation.h>

// A rotated secret keeps the same local account identity. The Keychain record
// itself binds it to both the login and the provider selected during binding.
static inline BOOL validBinding(NSDictionary *binding) {
    if (![binding isKindOfClass:NSDictionary.class]) return NO;
    NSString *identity = binding[@"accountId"];
    NSString *email = binding[@"email"];
    return [identity isKindOfClass:NSString.class] && [[NSUUID alloc] initWithUUIDString:identity] &&
        [email isKindOfClass:NSString.class] && email.length &&
        [@[@"qq", @"fudan", @"fudan-mail", @"163"] containsObject:binding[@"preset"]];
}

static inline BOOL recordMatchesBinding(id record, NSDictionary *binding) {
    return validBinding(binding) && [record isKindOfClass:NSDictionary.class] &&
        [binding isEqual:record[@"binding"]] && [record[@"password"] isKindOfClass:NSString.class];
}
