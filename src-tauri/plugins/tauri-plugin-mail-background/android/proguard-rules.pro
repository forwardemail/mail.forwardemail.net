# The mail engine finds these by name from native code (background.rs).
-keep class net.forwardemail.mailbackground.Engine { *; }
-keep interface net.forwardemail.mailbackground.Engine$Listener { *; }
-keepclassmembers class * implements net.forwardemail.mailbackground.Engine$Listener {
  public void onEvent(java.lang.String);
}
