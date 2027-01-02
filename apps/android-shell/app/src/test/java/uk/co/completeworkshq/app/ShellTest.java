package uk.co.completeworkshq.app;

import static org.junit.Assert.*;

import android.content.Context;
import android.content.Intent;
import android.content.pm.*;
import android.net.Uri;
import android.os.Bundle;
import java.util.*;
import org.json.*;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.*;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class ShellTest {
    private final Context context = RuntimeEnvironment.getApplication();
    private final String host = context.getString(R.string.app_host);

    private ActivityInfo launcher() throws Exception {
        Intent main = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
        return context.getPackageManager().getActivityInfo(main.getComponent(), PackageManager.GET_META_DATA);
    }

    private boolean opensInApp(String url) {
        Intent view = new Intent(Intent.ACTION_VIEW, Uri.parse(url)).addCategory(Intent.CATEGORY_BROWSABLE)
            .setPackage(context.getPackageName());
        return !context.getPackageManager().queryIntentActivities(view, 0).isEmpty();
    }

    @Test public void asksForNoPersonalPermissions() throws Exception {
        PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), PackageManager.GET_PERMISSIONS);
        List<String> asked = info.requestedPermissions == null ? List.of() : Arrays.asList(info.requestedPermissions);
        for (String permission : asked)
            assertTrue(permission, permission.startsWith(context.getPackageName() + "."));
    }

    @Test public void opensOnlyTheHttpsSite() throws Exception {
        String url = launcher().metaData.getString("android.support.customtabs.trusted.DEFAULT_URL");
        assertEquals("https://" + host + "/", url);
    }

    @Test public void siteLinkNamesTheSameHost() throws Exception {
        Bundle meta = context.getPackageManager().getApplicationInfo(context.getPackageName(), PackageManager.GET_META_DATA).metaData;
        JSONObject statement = new JSONArray(context.getString(meta.getInt("asset_statements"))).getJSONObject(0);
        assertEquals("delegate_permission/common.handle_all_urls", statement.getJSONArray("relation").getString(0));
        assertEquals("https://" + host, statement.getJSONObject("target").getString("site"));
    }

    @Test public void onlySignInLinksOpenInTheApp() {
        assertTrue(opensInApp("https://" + host + "/sign-in?invitationId=1"));
        // A customer who also has the app keeps their links in their own browser.
        assertFalse(opensInApp("https://" + host + "/customer/quote"));
        assertFalse(opensInApp("http://" + host + "/sign-in"));
        assertFalse(opensInApp("https://example.com/sign-in"));
    }

    @Test public void nothingIsBackedUpOrSentUnencrypted() {
        ApplicationInfo app = context.getApplicationInfo();
        assertEquals(0, app.flags & ApplicationInfo.FLAG_ALLOW_BACKUP);
        assertEquals(0, app.flags & ApplicationInfo.FLAG_USES_CLEARTEXT_TRAFFIC);
    }
}
