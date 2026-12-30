# Preserve line numbers and metadata for readable crash stack traces.
-keepattributes SourceFile,LineNumberTable,Signature,InnerClasses,EnclosingMethod,*Annotation*
-renamesourcefileattribute SourceFile

# Keep foreground upload service and manifest data model.
-keep class com.example.engine.GaleriBearUploadService { *; }
-keep class com.example.engine.GaleriBearUploadJobManifest { *; }
-keep class com.example.engine.GaleriBearUploadJobManifest$ManifestPhoto { *; }

# Keep OkHttp / Okio classes & silence optional JVM TLS warnings.
-keep class okhttp3.** { *; }
-keep interface okhttp3.** { *; }
-keep class okio.** { *; }
-dontwarn javax.annotation.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**

# Keep Google Play Services / Identity AuthorizationClient & suppress harmless warnings.
-keep class com.google.android.gms.** { *; }
-dontwarn com.google.android.gms.**

# Keep ExifInterface constants/reflection targets.
-keep class androidx.exifinterface.** { *; }
