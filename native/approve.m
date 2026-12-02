// The parent supplies the exact review on stdin. Nothing from the command line,
// terminal, Apple Events or the review text can grant LocalAuthentication.
#import <AppKit/AppKit.h>
#import <LocalAuthentication/LocalAuthentication.h>

int confirmMailAsterReview(NSString *review) {
    @autoreleasepool {
        if (!review.length) return 2;

        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        NSAlert *alert = [[NSAlert alloc] init];
        alert.messageText = @"MailAster · 确认这一封邮件";
        alert.informativeText = @"核对发件账号、收件人、正文和附件后，点击确认并使用 macOS 身份验证。";
        [alert addButtonWithTitle:@"取消"];
        [alert addButtonWithTitle:@"确认这封邮件"];
        NSScrollView *scroll = [[NSScrollView alloc] initWithFrame:NSMakeRect(0, 0, 580, 340)];
        scroll.hasVerticalScroller = YES;
        NSTextView *text = [[NSTextView alloc] initWithFrame:scroll.contentView.bounds];
        text.editable = NO;
        text.richText = NO;
        text.verticallyResizable = YES;
        text.autoresizingMask = NSViewWidthSizable;
        text.textContainer.widthTracksTextView = YES;
        text.font = [NSFont monospacedSystemFontOfSize:13 weight:NSFontWeightRegular];
        text.string = review;
        scroll.documentView = text;
        alert.accessoryView = scroll;
        [NSApp activateIgnoringOtherApps:YES];
        if ([alert runModal] != NSAlertSecondButtonReturn) return 1;

        LAContext *context = [[LAContext alloc] init];
        context.touchIDAuthenticationAllowableReuseDuration = 0;
        NSError *error = nil;
        if (![context canEvaluatePolicy:LAPolicyDeviceOwnerAuthentication error:&error]) return 2;
        __block int result = 2;
        dispatch_semaphore_t done = dispatch_semaphore_create(0);
        [context evaluatePolicy:LAPolicyDeviceOwnerAuthentication
                localizedReason:@"授权 MailAster 发送刚刚核对的这一封邮件"
                          reply:^(BOOL success, NSError *failure) {
            result = success ? 0 : 1;
            dispatch_semaphore_signal(done);
        }];
        while (dispatch_semaphore_wait(done, DISPATCH_TIME_NOW)) {
            [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.05]];
        }
        [context invalidate];
        return result;
    }
}

#ifndef MAILASTER_LAUNCHER
int main(void) {
    @autoreleasepool {
        NSData *input = [NSFileHandle.fileHandleWithStandardInput readDataToEndOfFile];
        return confirmMailAsterReview([[NSString alloc] initWithData:input encoding:NSUTF8StringEncoding]);
    }
}
#endif
