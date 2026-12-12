using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GamesByMalcs.Melvor2;
using GamesByMalcs.Melvor2.Cloud;
using GamesByMalcs.Melvor2.CloudMenus;
using GamesByMalcs.Melvor2.Components.Actions;
using GamesByMalcs.Melvor2.Components.ArtisanAction;
using GamesByMalcs.Melvor2.Components.CraftingAction;
using GamesByMalcs.Melvor2.Components.Experience;
using GamesByMalcs.Melvor2.Components.Inventories;
using GamesByMalcs.Melvor2.Components.Toolbelt;
using GamesByMalcs.Melvor2.Components.ToolbeltEquipping;
using GamesByMalcs.Melvor2.Conditions;
using GamesByMalcs.Melvor2.Data.Items;
using GamesByMalcs.Melvor2.Entities.Bank;
using GamesByMalcs.Melvor2.Entities.Fishing;
using GamesByMalcs.Melvor2.Entities.Astrology;
using GamesByMalcs.Melvor2.Entities.Agility;
using GamesByMalcs.Melvor2.Entities.Cooking;
using GamesByMalcs.Melvor2.Entities.Firemaking;
using GamesByMalcs.Melvor2.Entities.Herblore;
using GamesByMalcs.Melvor2.Entities.Hunting;
using GamesByMalcs.Melvor2.Entities.Mining;
using GamesByMalcs.Melvor2.Entities.Thieving;
using GamesByMalcs.Melvor2.Entities.Woodcutting;
using GamesByMalcs.Melvor2.MainMenu;
using GamesByMalcs.Melvor2.Saves;
using Godot;

namespace GodotPlugins.Game;

internal static class Main
{
    [UnmanagedCallersOnly]
    private static byte InitializeFromGameProject(nint engine, nint outgoing, nint incoming, int length)
    {
        try
        {
            Register(engine, outgoing, incoming, length);
            return 1;
        }
        catch (Exception)
        {
            return 0;
        }
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static void Register(nint engine, nint outgoing, nint incoming, int length)
    {
        var imports = new Godot.NativeInterop.GodotDllImportResolver(engine);
        NativeLibrary.SetDllImportResolver(typeof(GodotObject).Assembly, imports.OnResolveDllImport);
        Godot.NativeInterop.NativeFuncs.Initialize(incoming, length);
        Godot.Bridge.ManagedCallbacks.Create(outgoing);
        Godot.Bridge.ScriptManagerBridge.LookupScriptsInAssembly(typeof(GamesByMalcs.Melvor2.Game).Assembly);
        Godot.Bridge.ScriptManagerBridge.LookupScriptsInAssembly(typeof(Main).Assembly);
        Callable.From(Connect).CallDeferred();
    }

    private static void Connect()
    {
        var directory = System.Environment.GetEnvironmentVariable("MELVOR_CALCULATOR_BRIDGE_DIR");
        if (string.IsNullOrEmpty(directory) || Engine.GetMainLoop() is not SceneTree tree) return;
        var bridge = new CalculatorBridge(tree, directory);
        tree.ProcessFrame += bridge.Poll;
    }
}

internal sealed class CalculatorBridge(SceneTree tree, string directory)
{
    private readonly string requestFile = Path.Combine(directory, "request.json");
    private readonly string responseFile = Path.Combine(directory, "response.json");
    private static readonly PropertyInfo? GameProperty = typeof(GameDriver).GetProperty(
        "Game", BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic);
    private static readonly PropertyInfo? ActiveSaveId = typeof(SaveManager).GetProperty(
        "ActiveSaveId", BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic);
    private static readonly MethodInfo? ContinueToGame = typeof(MelvorCloudMenuView).GetMethod(
        "ContinueToGameButtonPressedHandler", BindingFlags.Instance | BindingFlags.NonPublic);
    private static readonly Func<ActionComponent, bool>? IsPerformingAction = typeof(ActionComponent)
        .GetProperty("IsPerformingAction", BindingFlags.Instance | BindingFlags.NonPublic)?
        .GetGetMethod(true)?.CreateDelegate<Func<ActionComponent, bool>>();
    private long nextPoll;
    private GameDriver? driver;
    private GamesByMalcs.Melvor2.Game? owner;
    private ActionComponent? active;
    private Func<bool>? ownsAction;
    private string? lease;
    private long lastFrame;
    private long elapsed;
    private int duration;
    private string? outcome;
    private Guid? activeCharacter;
    private string? autoLoadLease;
    private string? continueLease;
    private string? verifiedSaveHash;
    private Guid verifiedSaveId;
    private GamesByMalcs.Melvor2.Game? verifiedSaveGame;
    private string? goalItem;
    private int goalQuantity;
    private double gained;
    private Func<double>? goalStock;
    private bool reachWhenBelow;
    private bool countSpent;
    private Action? releaseGoal;
    private double GoalProgress => goalStock?.Invoke() ?? gained;
    private bool HasGoal => goalQuantity > 0 || goalLevel > 0 || reachWhenBelow;
    private bool GoalReached => (goalQuantity > 0 || reachWhenBelow) &&
        (reachWhenBelow ? GoalProgress <= goalQuantity : GoalProgress >= goalQuantity) ||
        goalLevel > 0 && goalExperience?.Level >= goalLevel;
    private ExperienceComponent? goalExperience;
    private int goalLevel;
    private string? trackerError;
    // GameDriver._PhysicsProcess ticks the game independently of its legacy ShouldTick property.
    private bool GamePaused => tree.Paused || driver is null || !driver.CanProcess() || !driver.IsPhysicsProcessing();
    private static Guid? CurrentCharacter => ActiveSaveId?.GetValue(null) as Guid?;

    public void Poll()
    {
        var now = System.Environment.TickCount64;
        if (active is not null && outcome is null)
        {
            try
            {
                if (CurrentCharacter != activeCharacter || !GodotObject.IsInstanceValid(driver) ||
                    !ReferenceEquals(GameProperty?.GetValue(driver), owner))
                    outcome = "action-changed";
                else if (ownsAction?.Invoke() != true) outcome = GoalReached ? "completed" : "action-changed";
                else if (!GamePaused)
                {
                    elapsed += Math.Clamp(now - lastFrame, 0, 250);
                    bool goalMet = GoalReached;
                    if (!goalMet && canProduceGoal?.Invoke() == false)
                        outcome = active.TryStop(false) ? "goal-product-unavailable" : "game-error";
                    else if (goalMet || duration > 0 && elapsed >= duration)
                        outcome = active.TryStop(false) ? (goalMet || !HasGoal ? "completed" : "goal-timeout") : "game-error";
                }
            }
            catch (Exception error) { outcome = "game-error"; trackerError = error.GetType().Name; }
            if (outcome is not null) UntrackItem();
        }
        lastFrame = now;
        if (now < nextPoll) return;
        nextPoll = now + 400;
        if (!File.Exists(requestFile)) return;
        string? id = null;
        string? operation = null;
        string? errorKind = null;
        string result;
        try
        {
            using var request = JsonDocument.Parse(File.ReadAllBytes(requestFile));
            File.Delete(requestFile);
            var root = request.RootElement;
            id = root.GetProperty("id").GetString();
            operation = root.GetProperty("operation").GetString();
            result = operation == "hello" ? "connected" : Execute(operation, root);
            if (operation == "inspect" && result == "game-error") errorKind = trackerError;
        }
        catch (Exception error)
        {
            if (id is null) return;
            result = "game-error";
            errorKind = error.GetType().Name;
        }
        string pending = responseFile + ".tmp";
        try
        {
            File.WriteAllText(pending, JsonSerializer.Serialize(new { id, state = result, errorKind }), new UTF8Encoding(false));
            File.Move(pending, responseFile, true);
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    private string Execute(string? operation, JsonElement root)
    {
        if (!GodotObject.IsInstanceValid(driver)) driver = FindDriver(tree.Root);
        if (driver is null || GameProperty?.GetValue(driver) is not GamesByMalcs.Melvor2.Game game ||
            !game.IsSaveLoaded) return operation == "start" ? TryLoadCharacter(root) : "action-changed";
        // 屠杀辅助：只读探查当前任务与装备预设，或按预设切换。放在 lease 解析之前，
        // 因为这两个操作不属于「跑行动」的状态机，请求里不带 lease。
        if (operation is "slayer-probe" or "slayer-swap")
        {
            if (operation == "slayer-swap" && (GamePaused || active is not null && outcome is null))
                return JsonSerializer.Serialize(new { ok = false, reason = "busy" });
            return SlayerOperation(operation, game, root);
        }
        var requestedLease = root.GetProperty("lease").GetString();
        if (operation is "inspect" or "stop")
        {
            if (lease != requestedLease || !ReferenceEquals(owner, game) || active is null ||
                CurrentCharacter != activeCharacter) return "action-changed";
            if (operation == "inspect")
            {
                if (outcome is not null) return outcome;
                var state = (GamePaused ? "paused:" : "running:") + (duration == 0 ? -1 : Math.Max(0, duration - elapsed));
                if (goalLevel > 0) state += ":" + (goalExperience?.Level ?? 0) + ":" + goalLevel;
                if (goalQuantity > 0 || reachWhenBelow)
                    state += ":" + (long)Math.Clamp(Math.Floor(GoalProgress), 0, int.MaxValue) + ":" + goalQuantity;
                return state + "@" + elapsed;
            }
            if (outcome is "completed" or "goal-timeout" or "goal-product-unavailable") return "stopped";
            if (root.TryGetProperty("keep", out var keep) && keep.ValueKind == JsonValueKind.True)
            {
                // Release tracking but leave the in-game action running.
                active = null;
                ownsAction = null;
                lease = null;
                UntrackItem();
                return "stopped";
            }
            if (ownsAction?.Invoke() != true) return "action-changed";
            if (!active.TryStop(false)) return "game-error";
            active = null;
            ownsAction = null;
            lease = null;
            UntrackItem();
            return "stopped";
        }
        if (operation != "start") return "game-error";
        if (requestedLease is not null && requestedLease == lease && ReferenceEquals(owner, game) &&
            active is not null && CurrentCharacter == activeCharacter) return "started";
        if (root.TryGetProperty("characterId", out var id) && id.ValueKind == JsonValueKind.String)
        {
            if (CurrentCharacter is not Guid saveId ||
                !string.Equals(id.GetString(), Convert.ToHexString(saveId.ToByteArray()),
                StringComparison.OrdinalIgnoreCase)) return "character-mismatch";
        }
        else if (root.GetProperty("character").GetString() != game.CharacterName) return "character-mismatch";
        if (RequestedSaveHash(root) is { } hash)
        {
            if (verifiedSaveHash != hash || verifiedSaveId != CurrentCharacter ||
                (verifiedSaveGame is not null && !ReferenceEquals(verifiedSaveGame, game))) return "save-copy-mismatch";
            verifiedSaveGame = game;
        }
        if (GamePaused) return "paused";
        var skill = root.GetProperty("skill").GetString();
        var target = root.GetProperty("target").GetString();
        if (!root.TryGetProperty("minutes", out var minutes) || !minutes.TryGetInt32(out var runMinutes) ||
            runMinutes < 0 || runMinutes > 1440 || string.IsNullOrEmpty(requestedLease)) return "game-error";
        if (!game.Entities.TryGetObjectById("MelvorBase:" + skill, out var entity) ||
            !entity.Components.TryGetValue("Action", out var component)) return "unsupported";
        var mode = root.TryGetProperty("goal", out var goal) ? goal.GetProperty("type").GetString() : null;
        var experience = mode == "level" && entity.Components.TryGetValue("Experience", out var exp) ?
            exp as ExperienceComponent : null;
        var value = mode is not null ? goal.GetProperty("value").GetInt32() : 0;
        if (mode == "level" && (experience is null || experience.LevelCap < value)) return "invalid-queue";
        if (experience?.Level >= value && value > 0) return "completed";
        var itemId = mode is "item" or "owned" or "spent" or "remaining" ?
            "MelvorBase:" + goal.GetProperty("item").GetString() : null;
        var inventory = game.Entities.TryGetObjectById("MelvorBase:Bank", out var bank) && bank is BankEntity bankEntity
            ? bankEntity.Inventory : null;
        if (root.TryGetProperty("skipWhenStock", out var conditions))
        {
            if (inventory is null || conditions.ValueKind != JsonValueKind.Array ||
                conditions.GetArrayLength() < 1 || conditions.GetArrayLength() > 20) return "invalid-queue";
            bool enough = true;
            foreach (var condition in conditions.EnumerateArray())
            {
                var conditionItem = "MelvorBase:" + condition.GetProperty("item").GetString();
                if (!inventory.ItemRegistry.TryGetObjectById(conditionItem, out var requiredItem) ||
                    !condition.GetProperty("value").TryGetInt32(out var threshold) || threshold < 1 || threshold > 1000000000)
                    return "invalid-queue";
                enough &= inventory.GetQuantity(requiredItem) >= threshold;
            }
            if (enough) return "skipped-stock";
        }
        if (itemId is not null && (inventory is null || !inventory.ItemRegistry.TryGetObjectById(itemId, out _)))
            return "invalid-queue";
        if (mode is "item" or "spent" && IsPerformingAction is null) return "game-error";
        if (mode == "recipes" && component is not (CookingActionComponent or ArtisanActionComponent or FiremakingActionComponent
            or HerbloreActionComponent)) return "invalid-queue";
        Func<double>? stock = null;
        if (mode is "owned" or "remaining")
        {
            if (inventory is null || !inventory.ItemRegistry.TryGetObjectById(itemId!, out var item)) return "invalid-queue";
            stock = () => inventory.GetQuantity(item);
            if (mode == "owned" ? stock() >= value : stock() <= value) return "completed";
        }
        Func<bool> goalCanProduce = () => true;
        if (mode is "item" or "owned" && component is ArtisanActionComponent producer)
        {
            var recipe = producer.ActiveRecipes.Values.FirstOrDefault(entry => entry.Recipe.Id == target);
            if (recipe is not null) goalCanProduce = () => CanProduce(producer, recipe, itemId!);
        }
        if (!goalCanProduce()) return "goal-product-unavailable";
        if (root.TryGetProperty("loadout", out var loadout))
        {
            var equipping = entity.Components.Values.OfType<ToolbeltEquippingComponent>().FirstOrDefault();
            if (equipping is null || inventory is null) return "loadout-unavailable";
            var belt = equipping.Toolbelt;
            var changes = new List<Func<bool>>();
            foreach (var entry in loadout.EnumerateArray())
            {
                var slotId = "MelvorBase:" + entry.GetProperty("slot").GetString();
                var slot = belt.Config.ToolbeltSlots.FirstOrDefault(candidate => candidate.Id == slotId);
                if (slot is null || !belt.TryGetActiveSlot(slot, out var activeSlot) ||
                    !slot.UnlockRequirements.AreMet) return "loadout-locked";
                var requested = entry.GetProperty("item");
                var worn = activeSlot.Equipped?.Item;
                if (requested.ValueKind == JsonValueKind.Null)
                {
                    if (worn is not null) changes.Add(() => {
                        equipping.UnequipSlot(slot);
                        return activeSlot.Equipped is null;
                    });
                    continue;
                }
                if (!inventory.ItemRegistry.TryGetObjectById("MelvorBase:" + requested.GetString(), out var item) ||
                    !item.Capabilities.TryGet<ToolbeltCapability>(out var capability) ||
                    capability.FitsInSlot != slot.FitsType || !capability.Requirements.AreMet) return "loadout-locked";
                if (worn == item && activeSlot.Quantity > 0) continue;
                if (belt.IsItemEquipped(item)) return "loadout-failed";
                var quantity = Math.Min((long)int.MaxValue, (long)inventory.GetQuantity(item));
                if (quantity < 1) return "loadout-missing";
                changes.Add(() => {
                    equipping.EquipItem(item, capability.CanEquipQuantity ? (int)quantity : 1, slot);
                    return activeSlot.Equipped?.Item == item && activeSlot.Quantity > 0;
                });
            }
            foreach (var change in changes) if (!change()) return "loadout-failed";
        }
        var result = component switch
        {
            WoodcuttingActionComponent wood => StartTree(game, wood, target),
            MiningActionComponent mining => StartRock(game, mining, target),
            FishingActionComponent fishing => StartFishing(game, fishing, target),
            HuntingActionComponent hunting => StartHunting(game, hunting, target,
                item => inventory?.GetQuantity(item) > 0),
            CookingActionComponent cooking => StartRecipe(game, cooking, target,
                cooking.ActiveRecipes.Values, entry => entry.Recipe.Id,
                entry => CanUse(entry.Recipe, entry.Recipe.Category), cooking.CanCreateRecipe,
                entry => { cooking.SelectRecipe(entry); cooking.StartCreating(); }, () => cooking.CreatingRecipe),
            HerbloreActionComponent herblore => StartRecipe(game, herblore, target,
                herblore.ActiveRecipes.Values, entry => entry.Recipe.Id,
                entry => CanUse(entry.Recipe, entry.Recipe.Category), herblore.CanCreateRecipe,
                entry => { herblore.SelectRecipe(entry); herblore.StartCreating(); }, () => herblore.CreatingRecipe),
            AstrologyActionComponent astrology => StartStudy(game, astrology, target),
            AgilityActionComponent agility => StartAgility(game, agility, target,
                root.TryGetProperty("path", out var agilityPath) && agilityPath.ValueKind == JsonValueKind.String
                    ? agilityPath.GetString() : null),
            ThievingActionComponent thieving => StartRecipe(game, thieving, target,
                thieving.ActiveRecipes.Values, entry => entry.Recipe.Id,
                entry => thieving.CanThieveRecipe(entry), _ => true,
                entry => thieving.TryStartActiveRecipe(entry), () => thieving.CurrentRecipe),
            ArtisanActionComponent artisan => StartRecipe(game, artisan, target,
                artisan.ActiveRecipes.Values, entry => entry.Recipe.Id,
                entry => CanUse(entry.Recipe, entry.Recipe.Category), artisan.CanCreateRecipe,
                entry => { artisan.SelectRecipe(entry); artisan.StartCreating(); }, () => artisan.CreatingRecipe),
            FiremakingActionComponent fire => StartRecipe(game, fire, target,
                fire.ActiveRecipes.Values, entry => entry.Recipe.Id,
                entry => CanUse(entry.Recipe, entry.Recipe.Category), fire.CanCreateRecipe,
                entry => { fire.SelectRecipe(entry); fire.StartCreating(); }, () => fire.CreatingRecipe),
            _ => "unsupported"
        };
        if (result == "started")
        {
            UntrackItem();
            lease = requestedLease;
            activeCharacter = CurrentCharacter;
            elapsed = 0;
            duration = runMinutes * 60000;
            outcome = null;
            trackerError = null;
            goalExperience = experience;
            goalLevel = mode == "level" ? value : 0;
            goalQuantity = mode is "item" or "owned" or "spent" or "remaining" or "recipes" ? value : 0;
            goalItem = itemId;
            goalStock = stock;
            canProduceGoal = goalCanProduce;
            reachWhenBelow = mode == "remaining";
            countSpent = mode == "spent";
            gained = 0;
            if (mode is "item" or "spent" && inventory is not null)
            {
                inventory.ItemQuantityChanged += TrackInventory;
                releaseGoal = () => inventory.ItemQuantityChanged -= TrackInventory;
            }
            if (mode == "recipes")
            {
                releaseGoal = component switch
                {
                    CookingActionComponent c => TrackRecipes<ActiveCookingRecipe>(h => c.RecipeCreated += h, h => c.RecipeCreated -= h),
                    ArtisanActionComponent a => TrackRecipes<ActiveArtisanRecipe>(h => a.RecipeCreated += h, h => a.RecipeCreated -= h),
                    FiremakingActionComponent f => TrackRecipes<ActiveFiremakingRecipe>(h => f.RecipeCreated += h, h => f.RecipeCreated -= h),
                    HerbloreActionComponent h => TrackRecipes<ActiveHerbloreRecipe>(handler => h.RecipeCreated += handler, handler => h.RecipeCreated -= handler),
                    _ => null
                };
            }
        }
        return result;
    }

    private string TryLoadCharacter(JsonElement request)
    {
        if (!request.TryGetProperty("characterId", out var id) || id.ValueKind != JsonValueKind.String ||
            id.GetString() is not string hex || hex.Length != 32 || !hex.All(Uri.IsHexDigit) ||
            !request.TryGetProperty("lease", out var leaseProperty) || leaseProperty.ValueKind != JsonValueKind.String ||
            leaseProperty.GetString() is not string requestedLease || requestedLease.Length == 0)
            return "character-required";
        var selected = new Guid(Convert.FromHexString(hex));
        if (selected == Guid.Empty || CurrentCharacter is not Guid current) return "character-required";
        if (current != Guid.Empty) return current == selected ? "character-loading" : "character-mismatch";
        if (autoLoadLease == requestedLease) return "character-load-failed";
        if (FindNode<SaveSelectPanel>(tree.Root) is not { } menu)
        {
            if (continueLease != requestedLease && ContinueToGame is not null &&
                FindNode<MelvorCloudMenuView>(tree.Root) is { } cloud)
            {
                continueLease = requestedLease;
                ContinueToGame.Invoke(cloud, null);
                return "character-loading";
            }
            return "character-required";
        }
        if (!menu.IsVisibleInTree()) return "character-required";
        if (!SaveManager.StoredSaves.TryGetValue(selected, out var saves)) return "character-not-found";
        var candidates = saves.Saves.Keys.OfType<LocalSaveSource>()
            .OrderByDescending(local => saves.Saves[local].Header.Timestamp);
        var hash = RequestedSaveHash(request);
        ISaveSource? source;
        try
        {
            if (hash is null)
            {
                // Use the same newest-save selection as the game's character list.
                source = saves.Saves.Where(entry => entry.Key.IsActive)
                    .OrderByDescending(entry => entry.Value.Header.Timestamp)
                    .ThenByDescending(entry => entry.Key is CloudSaveSource)
                    .Select(entry => entry.Key).FirstOrDefault();
            }
            else
            {
                source = candidates.FirstOrDefault(local =>
                    string.Equals(Convert.ToHexString(SHA256.HashData(local.GetSaveDataForId(selected))), hash,
                        StringComparison.OrdinalIgnoreCase));
                if (source is not null && saves.Saves.Any(entry => entry.Key is CloudSaveSource && entry.Key.IsActive &&
                    entry.Value.Header.Timestamp > saves.Saves[source].Header.Timestamp)) return "cloud-save-newer";
            }
        }
        catch (Exception)
        {
            return "character-load-failed";
        }
        if (source is null) return hash is null ? "character-not-found" : "save-copy-mismatch";
        autoLoadLease = requestedLease;
        verifiedSaveId = selected;
        verifiedSaveHash = hash;
        verifiedSaveGame = null;
        menu.SaveSelectedHandler(menu, new SaveSelectedEventArgs(selected, source));
        return "character-loading";
    }

    private static string? RequestedSaveHash(JsonElement request) =>
        request.TryGetProperty("saveHash", out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetString() : null;

    private Func<bool>? canProduceGoal;

    private static bool CanProduce(ArtisanActionComponent action, ActiveArtisanRecipe recipe, string itemId)
    {
        var normal = recipe.Stats.Products.Values.Any(product => product.Value.Item.Id == itemId &&
            product.Value.Quantity > 0 && product.Value.Chance > 0);
        var mode = recipe.CurrentRewardMode;
        if (mode is null || !mode.ShowAlternativeMode(recipe)) return true;
        if (mode is SacrificialAnvilRewardMode anvil)
            return !normal || anvil.Collectables.Any(drop => drop.Item.Id == itemId && drop.Weight > 0);
        if (mode is AstralOfferingsRewardMode offerings)
        {
            var level = recipe.Requirements.Conditions.OfType<LevelCondition>()
                .FirstOrDefault(condition => condition.Component == action.Experience)?.Level ?? 0;
            return normal || offerings.Rewards.Any(reward => reward.Item.Id == itemId &&
                level >= reward.MinLevel && level <= reward.MaxLevel && reward.Quantity > 0);
        }
        return true;
    }

    private void UntrackItem()
    {
        releaseGoal?.Invoke();
        releaseGoal = null;
    }

    private void TrackInventory(object? sender, ItemQuantityChangedEventArgs args)
    {
        if (args.Item.Id != goalItem || active is null || IsPerformingAction?.Invoke(active) != true ||
            ownsAction?.Invoke() != true) return;
        var delta = countSpent ? -args.QuantityChange : args.QuantityChange;
        if (delta <= 0) return;
        gained += delta;
        if (GoalReached) active.QueueOrTryStop();
    }

    private Action TrackRecipes<T>(Action<EventHandler<CraftingRecipeCreatedEventArgs<T>>> add,
        Action<EventHandler<CraftingRecipeCreatedEventArgs<T>>> remove) where T : IActiveCraftingRecipe
    {
        EventHandler<CraftingRecipeCreatedEventArgs<T>> handler = (_, args) =>
        {
            if (!args.IsSuccess || ownsAction?.Invoke() != true) return;
            gained++;
            if (GoalReached) active?.QueueOrTryStop();
        };
        add(handler);
        return () => remove(handler);
    }

    private string StartTree(GamesByMalcs.Melvor2.Game game, WoodcuttingActionComponent action, string? id)
    {
        var tree = action.Trees.Values.FirstOrDefault(entry => entry.Recipe.Id == id);
        if (tree is null) return "unsupported";
        if (!CanUse(tree.Recipe, tree.Recipe.Category)) return "locked";
        return Start(game, action, () => action.SelectTree(tree), () => ReferenceEquals(action.CuttingTree, tree));
    }

    private string StartRock(GamesByMalcs.Melvor2.Game game, MiningActionComponent action, string? id)
    {
        var rock = action.Rocks.Values.FirstOrDefault(entry => entry.Recipe.Id == id);
        if (rock is null) return "unsupported";
        if (!CanUse(rock.Recipe, rock.Recipe.Category)) return "locked";
        return Start(game, action, () => action.SelectRock(rock), () => ReferenceEquals(action.CurrentRock, rock));
    }

    private string StartFishing(GamesByMalcs.Melvor2.Game game, FishingActionComponent action, string? id)
    {
        foreach (var location in action.Locations.Values)
        {
            var recipe = location.Recipes.FirstOrDefault(entry => entry.Recipe.Id == id);
            if (recipe is null) continue;
            if (!CanUse(recipe.Recipe, location.Location)) return "locked";
            return Start(game, action, () => {
                if (!ReferenceEquals(action.CurrentLocation, location)) action.SetCurrentLocation(location);
                action.SelectRecipe(recipe);
            }, () => ReferenceEquals(action.CurrentRecipe, recipe));
        }
        return "unsupported";
    }

    private string StartHunting(GamesByMalcs.Melvor2.Game game, HuntingActionComponent action, string? id,
        Func<Item, bool> hasTrap)
    {
        var animal = action.Animals.Values.FirstOrDefault(entry => entry.Animal.Id == id);
        if (animal is null) return "unsupported";
        if (action.IsStarted)
            return ReferenceEquals(action.CurrentAnimal, animal)
                ? Start(game, action, () => { }, () => ReferenceEquals(action.CurrentAnimal, animal))
                : "action-in-use";
        if (!CanUse(animal.Animal, animal.Animal.Location)) return "locked";
        if (!action.CanTrackAnimal(animal) && (animal.SelectedTrap is null || action.AutoSwapToNextTrap))
        {
            var trap = animal.CompatibleTraps.LastOrDefault(hasTrap);
            if (trap is not null) animal.SelectTrap(trap);
            else if (animal.SelectedTrap is null && animal.Animal.EnableTrapless) animal.EnableTrapless();
        }
        if (!action.CanTrackAnimal(animal)) return "hunting-trap";
        return Start(game, action, () =>
        {
            action.SelectLocation(animal.Location);
            action.SelectAnimal(animal);
            action.StartTracking();
        }, () => ReferenceEquals(action.CurrentAnimal, animal));
    }

    private string StartStudy(GamesByMalcs.Melvor2.Game game, AstrologyActionComponent action, string? id)
    {
        var constellation = action.ActiveConstellations.Values.FirstOrDefault(entry => entry.Constellation.Id == id);
        if (constellation is null) return "unsupported";
        if (!CanUse(constellation, constellation.Constellation)) return "locked";
        return Start(game, action, () => action.StudyConstellation(constellation),
            () => ReferenceEquals(action.StudiedConstellation, constellation));
    }

    private string StartAgility(GamesByMalcs.Melvor2.Game game, AgilityActionComponent action, string? id, string? pathId)
    {
        var course = action.Courses.Values.FirstOrDefault(entry => entry.Course.Id == id);
        if (course is null) return "unsupported";
        if (!CanUse(course.Course)) return "locked";
        var path = course.ActivePaths.Values.FirstOrDefault(entry => pathId is null || entry.Path.Id == pathId);
        if (path is null) return "invalid-queue";
        return Start(game, action, () =>
        {
            course.SelectPath(path);
            action.SelectCourse(course);
        }, () => ReferenceEquals(action.CurrentPath, path));
    }

    private string StartRecipe<T>(GamesByMalcs.Melvor2.Game game, ActionComponent action, string? id,
        IEnumerable<T> entries, Func<T, string> recipeId, Func<T, bool> unlocked,
        Func<T, bool> canCreate, Action<T> start, Func<T?> current) where T : class
    {
        var recipe = entries.FirstOrDefault(entry => recipeId(entry) == id);
        if (recipe is null) return "unsupported";
        if (!unlocked(recipe)) return "locked";
        if (!(action.IsStarted && ReferenceEquals(current(), recipe)) && !canCreate(recipe)) return "materials";
        return Start(game, action, () => start(recipe), () => ReferenceEquals(current(), recipe));
    }

    private static bool CanUse(params object?[] records)
    {
        foreach (var record in records)
        {
            if (record is null) continue;
            foreach (var property in new[] { "Requirements", "DisplayRequirements", "AccessRequirements",
                "UnlockRequirements", "SecondaryRequirements" })
            {
                if (record.GetType().GetProperty(property)?.GetValue(record) is ConditionGroup gate && !gate.AreMet)
                    return false;
            }
        }
        return true;
    }

    private string Start(GamesByMalcs.Melvor2.Game game, ActionComponent action, Action select, Func<bool> selected)
    {
        bool IsCurrent() => action.IsStarted && selected();
        if (!IsCurrent()) select();
        if (!IsCurrent()) return "game-error";
        owner = game;
        active = action;
        ownsAction = IsCurrent;
        return "started";
    }

    private static GameDriver? FindDriver(Node root) => FindNode<GameDriver>(root);

    private static T? FindNode<T>(Node root) where T : Node
    {
        if (root is T node) return node;
        foreach (var child in root.GetChildren())
        {
            var found = FindNode<T>(child);
            if (found is not null) return found;
        }
        return null;
    }

    // ── 屠杀辅助 ──────────────────────────────────────────────────────────
    // 只做两件事：读出「当前屠杀目标 → 敌人的战斗类型 → 我方应当用哪种类型」，
    // 以及按预设名切换装备预设。切换走游戏自己的 LoadoutComponent.SwapToLoadout，
    // 不直接写任何装备槽，因此不会改动预设内容。

    private static readonly BindingFlags MemberFlags =
        BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;

    // 游戏的数据对象（CombatStyle 等）把 id 放在基类里，对外只暴露本地化名字，
    // 所以这里保留一个极小的反射读取口，用法与文件里既有的 PropertyInfo 一致。
    private static object? DataMember(object? target, string name)
    {
        if (target is null) return null;
        try
        {
            var type = target.GetType();
            var property = type.GetProperty(name, MemberFlags);
            if (property is not null) return property.GetValue(target);
            return type.GetField(name, MemberFlags)?.GetValue(target);
        }
        catch (Exception) { return null; }
    }

    private static string? NormalizeStyle(string? raw)
    {
        if (string.IsNullOrEmpty(raw)) return null;
        if (raw.Contains("Melee", StringComparison.OrdinalIgnoreCase) ||
            raw.Contains("近战") || raw.Contains("近戰")) return "Melee";
        if (raw.Contains("Ranged", StringComparison.OrdinalIgnoreCase) ||
            raw.Contains("远程") || raw.Contains("遠程") || raw.Contains("精准") || raw.Contains("精準")) return "Ranged";
        if (raw.Contains("Magic", StringComparison.OrdinalIgnoreCase) ||
            raw.Contains("魔法")) return "Magic";
        return null;
    }

    private static string? StyleName(object? style)
    {
        var name = NormalizeStyle(DataMember(style, "Id") as string ?? DataMember(style, "LocalId") as string);
        if (name is not null) return name;
        return NormalizeStyle((DataMember(style, "DisplayName") as GamesByMalcs.Melvor2.Localization.LocalizedString)?.Text);
    }

    private static string SlayerOperation(string? operation, GamesByMalcs.Melvor2.Game game, JsonElement root)
    {
        try
        {
            return operation == "slayer-swap" ? SwapLoadout(game, root) : ProbeSlayer(game);
        }
        catch (Exception error)
        {
            return JsonSerializer.Serialize(new { ok = false, reason = "error:" + error.GetType().Name });
        }
    }

    private static string ProbeSlayer(GamesByMalcs.Melvor2.Game game)
    {
        var result = new Dictionary<string, object?>
        {
            ["ok"] = false,
            ["character"] = game.CharacterName,
            ["task"] = null,
            ["enemyStyles"] = null,
            ["counterStyle"] = null,
            ["loadouts"] = Array.Empty<object>(),
            ["current"] = null,
            ["recommended"] = null,
            ["recommendedName"] = null,
            ["reason"] = null
        };
        // Game.Combat 是 internal，外部程序集拿不到，只能反射取；取到的对象本身是强类型，
        // 后面的成员访问仍然是编译期检查的。
        var combat = DataMember(game, "Combat") as GamesByMalcs.Melvor2.Entities.Combat.CombatEntity;
        if (combat is null) { result["reason"] = "no-combat"; return JsonSerializer.Serialize(result); }

        var tasks = combat.SlayerTasks;
        var master = tasks?.SelectedMaster ?? tasks?.RecentMaster;
        var enemy = master != null && master.TaskProgress < master.TaskLength ? master.CurrentTask : null;
        if (enemy is not null && master is not null)
        {
            result["task"] = new Dictionary<string, object?>
            {
                ["name"] = enemy.DisplayName?.Text,
                ["progress"] = master.TaskProgress,
                ["length"] = master.TaskLength
            };
        }

        var styles = new List<string>();
        if (enemy is not null)
            foreach (var style in enemy.AvailableStyles)
            {
                var name = StyleName(style);
                if (name is not null && !styles.Contains(name)) styles.Add(name);
            }
        if (styles.Count > 0) result["enemyStyles"] = styles;
        var counter = (styles.Count == 1 ? styles[0] : null) switch
        {
            "Melee" => "Magic",
            "Ranged" => "Melee",
            "Magic" => "Ranged",
            _ => null
        };
        result["counterStyle"] = counter;

        var loadouts = combat.Loadouts;
        var current = loadouts?.CurrentLoadout;
        result["current"] = current?.Name;
        var rows = new List<object>();
        if (loadouts is not null)
        {
            var index = 0;
            foreach (var slot in loadouts.LoadoutDisplayOrder)
            {
                if (slot is null) continue;
                var name = slot.Name;
                rows.Add(new Dictionary<string, object?>
                {
                    ["index"] = index,
                    ["name"] = name,
                    ["style"] = NormalizeStyle(name),
                    ["current"] = string.Equals(name, current?.Name, StringComparison.Ordinal)
                });
                index++;
            }
        }
        result["loadouts"] = rows;

        if (counter is not null)
        {
            var matches = rows.OfType<Dictionary<string, object?>>()
                .Where(row => string.Equals(row["style"] as string, counter, StringComparison.Ordinal)).ToList();
            var match = matches.Count == 1 ? matches[0] : null;
            if (match is not null)
            {
                result["recommended"] = match["index"];
                result["recommendedName"] = match["name"];
            }
            else result["reason"] = "no-loadout-for-style";
        }
        else if (enemy is null) result["reason"] = "no-task";
        else result["reason"] = "unknown-enemy-style";

        result["ok"] = true;
        return JsonSerializer.Serialize(result);
    }

    private static string SwapLoadout(GamesByMalcs.Melvor2.Game game, JsonElement root)
    {
        var result = new Dictionary<string, object?> { ["ok"] = false };
        var loadouts = (DataMember(game, "Combat") as GamesByMalcs.Melvor2.Entities.Combat.CombatEntity)?.Loadouts;
        if (loadouts is null) { result["reason"] = "no-loadouts"; return JsonSerializer.Serialize(result); }
        var slots = loadouts.LoadoutDisplayOrder?.Where(slot => slot is not null).ToList();
        if (slots is null || slots.Count == 0) { result["reason"] = "no-loadouts"; return JsonSerializer.Serialize(result); }

        var index = root.TryGetProperty("index", out var indexValue) && indexValue.TryGetInt32(out var parsed) ? parsed : -1;
        var wanted = root.TryGetProperty("name", out var nameValue) && nameValue.ValueKind == JsonValueKind.String
            ? nameValue.GetString() : null;
        var target = index >= 0 && index < slots.Count ? slots[index]
            : wanted is null ? null
            : slots.FirstOrDefault(slot => string.Equals(slot!.Name, wanted, StringComparison.Ordinal));
        if (target is null) { result["reason"] = "no-such-loadout"; return JsonSerializer.Serialize(result); }

        using var latest = JsonDocument.Parse(ProbeSlayer(game));
        if (index < 0 || !latest.RootElement.TryGetProperty("recommended", out var recommended) ||
            recommended.ValueKind != JsonValueKind.Number || recommended.GetInt32() != index)
            return JsonSerializer.Serialize(new { ok = false, reason = "action-changed" });
        var current = loadouts.CurrentLoadout;
        result["before"] = current?.Name;
        result["target"] = target.Name;
        if (string.Equals(current?.Name, target.Name, StringComparison.Ordinal))
        {
            result["ok"] = true;
            result["reason"] = "already";
            return JsonSerializer.Serialize(result);
        }
        loadouts.SwapToLoadout(target.Data);
        result["ok"] = true;
        return JsonSerializer.Serialize(result);
    }
}
