using System.Net;
using System.Net.Http.Json;
using ChatApp.Models.DTOs;
using static ChatApp.Tests.TestApi;

namespace ChatApp.Tests;

public sealed class UserTests(ChatAppFactory factory)
{
    [Fact]
    public async Task Search_matches_name_or_exact_email_and_excludes_the_caller()
    {
        var unique = Guid.NewGuid().ToString("N")[..8];
        var me = await factory.RegisterAsync($"Searcher {unique}");
        var target = await factory.RegisterAsync($"Zed {unique}");

        var byName = await Search(me, unique);
        Assert.Equal([target.Id], byName.Select(u => u.Id));

        var byEmail = await Search(me, target.Email.ToUpperInvariant());
        Assert.Equal([target.Id], byEmail.Select(u => u.Id));
    }

    [Fact]
    public async Task Search_treats_like_wildcards_literally()
    {
        var me = await factory.RegisterAsync();
        await factory.RegisterAsync("Someone Else");

        Assert.Empty(await Search(me, "%%"));
        Assert.Empty(await Search(me, "__"));
    }

    [Fact]
    public async Task Search_requires_a_minimum_query_length()
    {
        var me = await factory.RegisterAsync();
        var response = await me.Client.GetAsync("/api/users/search?q=a", Ct);
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
    }

    [Fact]
    public async Task Profile_can_be_read_and_renamed()
    {
        var me = await factory.RegisterAsync("Old Name");

        var form = new MultipartFormDataContent { { new StringContent("  New Name "), "fullName" } };
        var update = await me.Client.PutAsync("/api/users/me", form, Ct);
        Assert.Equal(HttpStatusCode.OK, update.StatusCode);

        var profile = await me.Client.GetFromJsonAsync<UserProfileResponse>("/api/users/me", Ct);
        Assert.Equal("New Name", profile!.FullName);
        Assert.Equal(me.Email, profile.Email);
    }

    [Fact]
    public async Task Profile_update_without_fields_is_a_bad_request()
    {
        var me = await factory.RegisterAsync();
        var response = await me.Client.PutAsync("/api/users/me", new MultipartFormDataContent(), Ct);
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
    }

    [Fact]
    public async Task Public_user_lookup_hides_email()
    {
        var me = await factory.RegisterAsync();
        var other = await factory.RegisterAsync("Other");

        var json = await me.Client.GetStringAsync($"/api/users/{other.Id}", Ct);

        Assert.Contains("Other", json);
        Assert.DoesNotContain(other.Email, json);
        Assert.Equal(HttpStatusCode.NotFound, (await me.Client.GetAsync($"/api/users/{Guid.NewGuid()}", Ct)).StatusCode);
    }

    private static async Task<List<UserSummaryResponse>> Search(TestUser user, string query) =>
        (await user.Client.GetFromJsonAsync<List<UserSummaryResponse>>(
            $"/api/users/search?q={Uri.EscapeDataString(query)}", Ct))!;
}
