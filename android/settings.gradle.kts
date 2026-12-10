// Maven Central 은 GitHub Actions 러너에 429(요청 과다)를 자주 돌려줌 → 구글의 Maven Central 미러를 먼저 쓰고,
// 미러에 없는 것만 Maven Central 에서 받음 (Gradle 은 429 같은 오류가 나면 다음 저장소로 넘어가지 않고 실패하므로 순서가 중요)
pluginManagement {
    repositories {
        google()
        maven("https://maven-central.storage-download.googleapis.com/maven2/")
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        maven("https://maven-central.storage-download.googleapis.com/maven2/")
        mavenCentral()
    }
}
rootProject.name = "CamCue"
include(":app")
